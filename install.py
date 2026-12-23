"""Install Loopy into Windows Herdr Desktop from Windows or WSL."""

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent
MODS = ("better-icons", "file-editor", "project-search", "git-diff", "file-explorer",
        "loopy-usage", "loopy-projects", "loopy-timeline", "loopy-sessions")
PI_EXTENSION = ROOT / "pi/loopy-timeline.js"
NODE_SELECTOR = ROOT / "mods/loopy-timeline/node.sh"
PI_TARGET = "extensions/loopy-timeline.js"
# Pi files predate the Herdr manifest and can be installed independently.
# Append each shipped extension's LF-normalized fingerprint, keeping older ones.
PI_RELEASES = {
    "0438ed3781ee23b49bd6220d39a2eb8e154d545220960cc5dac870d314c0809b",
    "acf6cccf44455044df6f1bcd3b276a0784c53a6b59a48f2504a8a6adb26c3e60",
}
MANIFEST = ".loopy-files.json"
LOOPY_SETTINGS = "loopy/settings.json"
CLIPBOARD_SOURCE = "mods/file-explorer/clipboard.cs"
CLIPBOARD_EXE = "loopy/clipboard.exe"
PDF_EXE = "loopy/pdf/loopy-pdf.exe"
PDF_DLL = "loopy/pdf/pdfium.dll"
PDF_ARCHIVE_SHA256 = "833856b2022c69403098554ecadda091a2628f9a41cc54620c565f3379beef2c"
DEFAULT_EXCLUDES = {f"**/{name}": True for name in ("__pycache__", ".idea", ".ipynb_checkpoints", "out", "target")}
DEFAULT_TRASH = {"autoClean": True, "retentionDays": 30, "maxSizeGB": 5, "intervalDays": 1}
FONT_FILES = {
    "LoopyLarkPlusSC-OFL.txt": "d204b8f64bd4160f3e69bab087a6f9828841e903d7f7a897645cb897029e0f9f",
    "LoopyLarkPlusSC-Regular.ttf": "7f84ae0be33e6b7945bceca0407f3677beb92f7fe45867a7dae250e1bf415bde",
    "LoopyLarkPlusSC-Bold.ttf": "f7c04b2e052a25e7a73abeddfdf116740423432ad2669ce45da18e3f94b4029b",
}


def herdr_home():
    if os.name == "nt":
        profile = os.environ.get("USERPROFILE")
        if not profile:
            raise SystemExit("找不到 Windows 用户目录，请检查 USERPROFILE。")
    else:
        # Even in WSL mode the desktop app reads the Windows user's config.
        try:
            win_home = subprocess.check_output(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                 "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $env:USERPROFILE"],
                encoding="utf-8-sig", timeout=10,
            ).strip()
            profile = subprocess.check_output(
                ["wslpath", "-u", win_home], encoding="utf-8", timeout=10
            ).strip()
        except (OSError, subprocess.SubprocessError, UnicodeError) as error:
            raise SystemExit("无法定位 Herdr 配置，请检查 WSL 中的 powershell.exe 和 wslpath，"
                             "或改用 Windows PowerShell，将 python3 换成 py -3。") from error
        if not win_home or not profile.startswith("/"):
            raise SystemExit("无法从 WSL 获取 Windows 用户目录，请检查 USERPROFILE 和 wslpath。")
    return Path(profile) / ".config" / "herdr-app"


def merge_keys(original):
    current = json.loads(original.decode("utf-8-sig"))
    extra = json.loads((ROOT / "keys.json").read_text(encoding="utf-8"))
    for group, bindings in extra.items():
        section = current.setdefault(group, {})
        for key, action in bindings.items():
            if key in section or key in current.get("global", {}):
                print(f"保留已有快捷键 {group} {key}")
            else:
                section[key] = action
    return json.dumps(current, ensure_ascii=False, indent=2) + "\n"


def font_digest(path):
    # Older local copies of the license differ only in trailing whitespace.
    if path.suffix == ".txt":
        lines = path.read_bytes().splitlines()
        return hashlib.sha256(b"\n".join(line.rstrip() for line in lines) + b"\n").hexdigest()
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def check_path(path, directory=False):
    """Reject links, Windows junctions and wrong file types before touching a target."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    reparse = getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    if reparse or not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode):
        raise SystemExit(f"路径类型异常或指向其他位置，已停止操作。{path}")
    return True


def digest(path, data):
    # The Windows and WSL checkouts may use different endings for text assets.
    # Bash needs LF. Compare executables, user data and the manifest byte for byte.
    if path.suffix not in (".bash", ".exe", ".dll") and path.name not in (
            "keys.json", "keys.json.bak-loopy", "settings.json", MANIFEST):
        data = data.replace(b"\r\n", b"\n")
    return hashlib.sha256(data).hexdigest()


def fingerprint(path):
    return font_digest(path) if path.name in FONT_FILES else digest(path, path.read_bytes())


def installed(app, relative):
    target = app / relative
    for parent in reversed(Path(relative).parents):
        check_path(app / parent, directory=True)
    return fingerprint(target) if check_path(target) else None


def publish(app, changes):
    """Stage on the same volume. Keep old files until the last replacement succeeds."""
    if not changes:
        return
    temp = Path(tempfile.mkdtemp(dir=app, prefix=".loopy-"))
    staged, copies = temp / "new", temp / "before"
    published, created = [], []
    linked = set()
    cleanup = False
    try:
        for name, (source, old, new) in changes.items():
            dest = staged / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(source, bytes):
                dest.write_bytes(source)
            else:
                shutil.copyfile(source, dest)
            if fingerprint(dest) != new:
                raise SystemExit(f"准备安装时文件已变化，请重试。{name}")
            if old is not None:
                saved = copies / name
                saved.parent.mkdir(parents=True, exist_ok=True)
                if not check_path(app / name):
                    raise SystemExit(f"本机文件已移走，请重试。{name}")
                shutil.copy2(app / name, saved)
                if fingerprint(saved) != old:
                    raise SystemExit(f"备份时发现本机文件已变化，请重试。{name}")
            # DrvFS with Linux metadata creates the staged EXE as a data file.
            # Change only the verified staging copy, preserving private modes.
            if name in (CLIPBOARD_EXE, PDF_EXE) and os.name != "nt" and not dest.stat().st_mode & stat.S_IXUSR:
                mode = (saved if old is not None else dest).stat().st_mode & 0o777
                dest.chmod(mode | stat.S_IXUSR)
        for name, (_, old, new) in changes.items():
            target = app / name
            if installed(app, name) != old:
                raise SystemExit(f"本机文件已变化，请退出 Herdr 后重试。{target}")
            for parent in reversed(Path(name).parents):
                folder = app / parent
                if not check_path(folder, directory=True):
                    folder.mkdir()
                    created.append(folder)
            # Record intent first. An interrupt can arrive immediately after
            # replace succeeds, before the next Python statement runs.
            published.append((name, old, new))
            create_only = old is None and name in (PI_TARGET, CLIPBOARD_EXE, PDF_EXE, PDF_DLL)
            if create_only and os.name == "nt":
                # Windows rename refuses an existing destination, including
                # on WSL shares where hard links may be unavailable.
                (staged / name).rename(target)
            elif name == LOOPY_SETTINGS or create_only:
                # Never overwrite a file created since the last check.
                linked.add(name)
                os.link(staged / name, target)
            else:
                (staged / name).replace(target)
        cleanup = True
    except BaseException as failure:
        # Roll back in reverse order. Never destroy a concurrent edit or the only backup.
        keep = False
        for name, old, new in reversed(published):
            try:
                if name in linked:
                    if not check_path(app / name) or not (staged / name).samefile(app / name):
                        continue  # Never remove a settings file created by another writer.
                elif (staged / name).exists():
                    continue  # The atomic replacement never happened.
                if installed(app, name) != new:
                    keep = True
                elif old is None:
                    (app / name).unlink()
                else:
                    (copies / name).replace(app / name)
            except (OSError, SystemExit, KeyboardInterrupt):
                keep = True
        for folder in reversed(created):
            try:
                folder.rmdir()
            except (OSError, KeyboardInterrupt):
                keep = True
        if keep:
            raise SystemExit(f"未能完全回滚，请保留并检查备份目录 {temp}") from failure
        cleanup = True
        raise
    finally:
        if cleanup:
            try:
                shutil.rmtree(temp)
            except OSError:
                print(f"临时目录未能清理，退出 Herdr 后可删除 {temp}")


def add_data(changes, name, data, original=None):
    old = digest(Path(name), original) if original is not None else None
    changes[name] = (data, old, digest(Path(name), data))


def seed_settings(app, changes):
    """Import previous Files preferences once. The user owns the file after creation."""
    target = app / LOOPY_SETTINGS
    if check_path(target.parent, directory=True) and check_path(target):
        return

    def preference(filename, *keys):
        path = app / filename
        if not check_path(path):
            return None
        try:
            value = json.loads(path.read_bytes())
        except ValueError:
            return None
        for key in keys:
            if not isinstance(value, dict):
                return None
            value = value.get(key)
        return value

    rules = preference("shared.json", "files.exclude")
    if not isinstance(rules, dict) or not all(isinstance(v, bool) for v in rules.values()):
        rules = DEFAULT_EXCLUDES
    config = {"files.exclude": rules, "files.trash": DEFAULT_TRASH}
    if preference("settings.json", "layouts", "loopy", "files_exclude") is False:
        config["files.excludeEnabled"] = False
    data = json.dumps(config, ensure_ascii=False, indent=2) + "\n"
    add_data(changes, LOOPY_SETTINGS, data.encode("utf-8"))


def fonts():
    for name, expected in FONT_FILES.items():
        source = ROOT / "fonts" / name
        if not check_path(source) or font_digest(source) != expected:
            raise SystemExit(f"字体包缺失或损坏，请重新下载完整仓库。{name}")
        yield "fonts/" + name, source, expected


def pdf_files():
    """Verify the offline release before reading any members. Publish via the normal transaction."""
    source = ROOT / "tools/pdf/windows-x64.zip"
    data = source.read_bytes() if check_path(source) else b""
    if hashlib.sha256(data).hexdigest() != PDF_ARCHIVE_SHA256:
        raise SystemExit("PDFium 预览包缺失或损坏，请重新下载完整仓库。")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for member in archive.namelist():
            if not re.fullmatch(r"(?:licenses/)?[A-Za-z0-9][A-Za-z0-9_.-]*", member):
                raise SystemExit("PDFium 预览包中的路径无效。")
            name = "loopy/pdf/" + member
            content = archive.read(member)
            yield name, content, digest(Path(name), content)


def pdf_installed(app):
    # The editor also needs a matching record before it will launch the helper.
    if not check_path(app / MANIFEST):
        return False
    try:
        record = json.loads((app / MANIFEST).read_bytes())
    except ValueError:
        return False
    files = record.get("files") if isinstance(record, dict) else None
    return isinstance(files, dict) and all(
        files.get(name) == expected == installed(app, name)
        for name, _, expected in pdf_files() if name in (PDF_EXE, PDF_DLL))


def compile_clipboard(app, expected=None):
    """Build from this checkout in an empty Windows directory, never run the result."""
    if os.name != "nt":
        # A Linux-only profile cannot host the Windows helper.
        if not os.environ.get("WSL_DISTRO_NAME"):
            return None
        folder = subprocess.check_output(["wslpath", "-w", app], encoding="utf-8", timeout=10)
        if folder[1:3] != ":\\":
            return None
    command = r"""
$ErrorActionPreference = 'Stop'
$compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
& $compiler /nologo /noconfig /optimize+ /codepage:65001 /target:exe /out:clipboard.exe `
    /reference:System.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
    /reference:System.Web.Extensions.dll clipboard.cs
exit $LASTEXITCODE
"""
    with tempfile.TemporaryDirectory(dir=app, prefix=".loopy-build-") as work:
        source = Path(work) / "clipboard.cs"
        shutil.copyfile(ROOT / CLIPBOARD_SOURCE, source)
        if expected and fingerprint(source) != expected:
            raise SystemExit(f"准备编译时文件已变化，请重试。{CLIPBOARD_SOURCE}")
        subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                       cwd=work, check=True, timeout=30, capture_output=True)
        return (Path(work) / "clipboard.exe").read_bytes()


def prepare_clipboard(app, changes, previous, built, inventory):
    """Enable only a known build of this source. Keep old hashes for a safe retry."""
    source = inventory.get(CLIPBOARD_SOURCE)
    if not source:
        return None
    old = installed(app, CLIPBOARD_EXE)
    if old is not None:
        if old != previous.get(CLIPBOARD_EXE):
            print(f"保留已有文件 {CLIPBOARD_EXE}，粘贴时使用 PowerShell。")
            return None
        inventory[CLIPBOARD_EXE] = old
        if built == source:
            return source
    try:
        data = compile_clipboard(app, source)
    except (OSError, subprocess.SubprocessError):
        print("无法编译剪贴板工具，粘贴时使用 PowerShell。")
        return None
    if not data:
        return None
    new = digest(Path(CLIPBOARD_EXE), data)
    inventory[CLIPBOARD_EXE] = new
    if old != new:
        changes[CLIPBOARD_EXE] = (data, old, new)
    return source


def install_font(app):
    """Upgrade an existing Loopy layout without reinstalling mods or shortcuts."""
    layout = app / "layouts/loopy.json"
    if not installed(app, "layouts/loopy.json"):
        raise SystemExit(f"请先安装 Loopy，未找到可更新的布局 {layout}")
    original = layout.read_bytes()
    current = json.loads(original.decode("utf-8-sig"))
    if not isinstance(current, dict) or current.get("id") != "root":
        raise SystemExit(f"无法识别 Loopy 布局，已保留原文件。{layout}")
    option = json.loads((ROOT / "layouts/loopy.json").read_text(encoding="utf-8"))["options"]["loopy_font"]
    options = current.setdefault("options", {})
    if not isinstance(options, dict) or ("loopy_font" in options and options["loopy_font"] != option):
        raise SystemExit(f"布局选项冲突，已保留原文件。{layout}")

    changes = {}
    for name, source, expected in fonts():
        current_digest = installed(app, name)
        if current_digest is None:
            changes[name] = (source, None, expected)
        elif current_digest != expected:
            raise SystemExit(f"已有同名文件且内容不同，已停止安装。{name}")
    if "loopy_font" not in options:
        options["loopy_font"] = option
        data = (json.dumps(current, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        add_data(changes, "layouts/loopy.json", data, original)
    publish(app, changes)
    print("Loopy Lark Plus SC 已就绪，可在 Settings → Look 中切换。")


def install_pi(profile):
    # Pi discovers personal extensions in the environment where the CLI runs.
    agent = profile / ".pi/agent"
    if not check_path(profile / ".pi", directory=True) or not check_path(agent, directory=True):
        return False
    dest = agent / PI_TARGET
    old = installed(agent, PI_TARGET)
    new = fingerprint(PI_EXTENSION)
    if old == new:
        print(f"Pi 时间轴扩展已是当前版本。{dest}")
        return True
    if old is not None and old not in PI_RELEASES:
        raise SystemExit(f"同名文件已修改或版本未知，已保留原文件。{dest}")
    publish(agent, {PI_TARGET: (PI_EXTENSION, old, new)})
    action = "更新" if old is not None else "安装"
    print(f"已{action} Pi 时间轴扩展 {dest}，已打开的 Pi 可用 /reload 加载。")
    return True


def selected_wsl(app):
    path = app / "settings.json"
    if path.is_file():
        settings = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(settings, dict):
            raise ValueError("Herdr settings.json 格式错误")
        distro = settings.get("wsl")
        if distro:
            if not isinstance(distro, str) or not distro.isprintable():
                raise ValueError("Herdr 的 WSL 发行版名称无效")
            return distro.strip() or None


def pi_profiles(app):
    yield app.parent.parent  # Windows user profile
    if os.name != "nt":
        yield Path.home()
        return
    distro = selected_wsl(app)
    if distro:
        path = subprocess.check_output(
            ["wsl.exe", "--distribution", distro, "--exec", "sh", "-c", 'wslpath -w "$HOME"'],
            encoding="utf-8", timeout=15,
        ).strip()
        if path:
            yield Path(path)


def sync_pi_profiles(app):
    # Pi is optional. A conflict on one side must not block the other.
    try:
        for profile in pi_profiles(app):
            try:
                install_pi(profile)
            except (OSError, SystemExit) as error:
                print(f"已跳过 {profile} 的 Pi 时间轴扩展。{error}")
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        print(f"无法检查 WSL 的 Pi 扩展，可在对应环境运行 python3 install.py --pi。{error}")


def bundle():
    """Only files shipped by this checkout are destinations. Never use paths from an installed manifest."""
    icons = ROOT / "mods/better-icons"
    if not (icons / "icons.json").is_file() or not any((icons / "icons").glob("*.svg")):
        raise SystemExit("图标不完整，请下载完整仓库。")
    for mod in MODS:
        folder = ROOT / "mods" / mod
        if not all((folder / name).is_file() for name in ("mod.json", "main.js")):
            raise SystemExit(f"模块 {mod} 不完整，请下载完整仓库。")
        for source in sorted(folder.rglob("*")):
            if source.name in ("gpui-kit.d.ts", "jsconfig.json") or "__pycache__" in source.parts:
                continue
            if source.is_dir():
                check_path(source, directory=True)
                continue
            check_path(source)
            yield source.relative_to(ROOT).as_posix(), source, fingerprint(source)
        for name in ("LICENSE", "NOTICE"):
            yield f"mods/{mod}/{name}", ROOT / name, fingerprint(ROOT / name)
    for name in ("themes/loopy-monokai.json", "layouts/loopy.json"):
        yield name, ROOT / name, fingerprint(ROOT / name)
    yield from fonts()
    yield from pdf_files()


def require_herdr(app):
    if not (check_path(app, directory=True) and check_path(app / "keys.json")
            and check_path(app / "layouts", directory=True)):
        raise SystemExit(f"找不到 Herdr 配置，请先启动一次 Herdr 并确认路径 {app}")


# Run one bounded probe per environment. Never open a document viewer or an
# agent, load shell profiles, or invoke a package manager to check availability.
# Even in WSL mode the desktop clipboard helper is built on Windows.
WINDOWS_HOST = r"""
if (Test-Path -LiteralPath ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory() + 'csc.exe')) { 'csc' }
'done'
"""

WINDOWS_TOOLS = r"""
function Find-Program($name) {
    (Get-Command -Name $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
foreach ($name in 'git','rg','node') {
    $exe = Find-Program "$name.exe"
    if ($exe) {
        $v = @(& $exe --version 2>$null)
        if ($LASTEXITCODE -eq 0) { "$name $($v[0])" }
    }
}
# List registered interpreters without asking a launcher to install Python.
$launcher = Find-Program 'py.exe'
$registered = $null
if ($launcher) {
    $versions = & $launcher -0 2>&1
    foreach ($line in $versions) {
        if ("$line" -match '^\s*-(?:V:)?(3\.\d+)') { $registered = $Matches[1]; break }
    }
}
$python = Find-Program 'python.exe'
if ($registered) { "python $registered" }
elseif ($python -and $python -notlike '*\WindowsApps\*') {
    "python $(& $python --version 2>&1)"
}
$git = Find-Program 'git.exe'
$shells = @('C:\Program Files\Git\usr\bin\sh.exe','C:\Program Files (x86)\Git\usr\bin\sh.exe')
if ($git) {
    $base = & $git --exec-path 2>$null
    if ($base) { $shells += "$base\..\..\..\usr\bin\sh.exe","$base\..\..\..\bin\sh.exe" }
}
if ((Find-Program 'sh.exe') -or ($shells | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })) { 'sh' }
foreach ($name in 'pdfinfo','pdftoppm','mutool') {
    if (Find-Program $name) { $name }
}
""" + WINDOWS_HOST

WSL_TOOLS = r"""
for name in python3 git rg; do
    version=$("$name" --version 2>/dev/null) || continue
    printf '%s %s\n' "$name" "$version" | head -n 1
done
if [ -n "$loopy_node" ] && version=$("$loopy_node" --version 2>/dev/null); then
    printf 'node %s\n' "$version"
fi
for name in ffmpeg ffprobe pdfinfo pdftoppm mutool; do
    command -v "$name" >/dev/null 2>&1 && printf '%s\n' "$name"
done
echo done
"""


def local_node_available():
    if os.name == "nt":
        return bool(shutil.which("node"))
    try:
        script = NODE_SELECTOR.read_text(encoding="utf-8") + '\n[ -n "$loopy_node" ]'
        return subprocess.run(["/bin/sh", "-c", script], timeout=3, stdin=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def probe_tools(command):
    output = subprocess.check_output(command, timeout=12, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                     encoding="utf-8-sig", errors="replace")
    tools = {}
    lines = output.splitlines()
    if not lines or lines[-1] != "done":
        raise ValueError("依赖检查未完成")
    for line in lines[:-1]:
        name, _, version = line.partition(" ")
        match = re.search(r"\d+\.\d+(?:\.\d+)?", version)
        tools[name] = match.group() if match else ""
    return tools


def report_tools(tools, windows, host_only=False):
    """Report only the features affected in this environment."""
    missing = []

    def report(label, available, effect, win_hint, package, recommended=False):
        if available:
            print(f"  [OK] {label}")
            return
        level = "建议" if recommended else "可选"
        print(f"  [{level}] 当前环境未找到 {label}，{effect}。")
        if windows:
            print(f"         {win_hint}")
        missing.append(package)

    if windows:
        print("  [OK] Windows PowerShell")
        report("C# 编译器 (csc.exe)", "csc" in tools, "无法编译剪贴板工具",
               "仍可使用已编译的工具或 PowerShell。", None)
        if host_only:
            return bool(missing)

    version = tools.get("python" if windows else "python3")
    python_ok = version and tuple(map(int, version.split("."))) >= (3, 9)
    label = "Python " + version if python_ok else "Python 3.9+" + (f"（当前为 Python {version}）" if version else "")
    report(label, python_ok, "会话历史和额度查询不可用",
           "安装 Python 3.9+，确保 py -3 或 python 可用。", "python3", True)
    git_effect = "Git 管理不可用"
    if windows and "sh" not in tools:
        git_effect += "，部分文件操作和搜索也会受影响"
    report(("Git " + tools.get("git", "")).strip(), "git" in tools, git_effect, "winget install Git.Git", "git", True)
    if windows and "git" in tools:
        report("sh.exe", "sh" in tools, "部分文件操作和搜索不可用",
               "请检查 Git for Windows 是否包含 Git Bash。", "git", True)
    report(("ripgrep (rg) " + tools.get("rg", "")).strip(), "rg" in tools, "全文搜索不可用",
           "winget install BurntSushi.ripgrep.MSVC", "ripgrep", True)
    report(("Node.js " + tools.get("node", "")).strip(), "node" in tools, "Pi 时间轴不可用",
           "winget install OpenJS.NodeJS.LTS", "nodejs")
    if not windows:
        report("FFmpeg (ffmpeg + ffprobe)", {"ffmpeg", "ffprobe"} <= tools.keys(),
               "WSL 图片预览将使用备用方式", None, "ffmpeg")
    if {"pdfinfo", "pdftoppm"} <= tools.keys():
        print("  [备用] Poppler")
    elif "mutool" in tools:
        print("  [备用] MuPDF")
    if not windows and missing:
        print("  Ubuntu / Debian 可按需安装以下软件包")
        print("    sudo apt install " + " ".join(missing))
    return bool(missing)


def check_wsl_tools(distro):
    # Use the same default user and PATH from either installer entry point.
    # An activated virtual environment in the caller may shadow system tools.
    current = os.environ.get("WSL_DISTRO_NAME") if os.name != "nt" else None
    target = distro or current
    print(f"WSL · {target or '默认发行版'}")
    selection = ["--distribution", target] if target else []
    shell = ["sh", "-c", NODE_SELECTOR.read_text(encoding="utf-8") + WSL_TOOLS]
    commands = [["wsl.exe", *selection, "--exec", *shell]]
    if current and current.casefold() == target.casefold():
        commands.append(shell)
    for command in commands:
        try:
            tools = probe_tools(command)
        except (OSError, subprocess.SubprocessError, ValueError):
            continue
        if command == shell:
            print("  无法通过 wsl.exe 检查，已改用当前终端的 PATH。")
        return report_tools(tools, windows=False)
    print("  [未检查] 无法检测 WSL 工具，请确认该发行版可用。")
    return True


def check_dependencies(app, *, all_envs=False, check_only=False):
    print("正在检测 Herdr 运行环境…")
    print(f"[OK] 安装器使用 Python {sys.version.split()[0]}")
    require_herdr(app)
    print(f"[OK] Herdr Desktop 配置 {app}")
    if check_only:
        if pdf_installed(app):
            print("[OK] 内置 PDFium（Windows x64 和 WSL 共用）")
        else:
            print("[提示] 未找到匹配的内置 PDFium，安装或更新 Loopy 可补齐预览组件。")
    else:
        print("[内置] PDFium 随 Loopy 安装，Windows x64 和 WSL 共用。")
    try:
        distro = selected_wsl(app)
    except (OSError, ValueError):
        print("[未检查] 无法从 Herdr 的 settings.json 读取运行模式，请检查配置。")
        if not all_envs:
            return True
        distro = None
    else:
        print(f"[OK] 当前模式 WSL（{distro}）" if distro else "[OK] 当前模式 Windows")

    host_only = bool(distro) and not all_envs
    print("Windows 宿主组件" if host_only else "Windows")
    script = WINDOWS_HOST if host_only else WINDOWS_TOOLS
    try:
        tools = probe_tools(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script])
    except (OSError, subprocess.SubprocessError, ValueError):
        print("  [未检查] 无法检测 Windows 工具，请检查 powershell.exe 是否可用。")
        warnings = True
    else:
        warnings = report_tools(tools, windows=True, host_only=host_only)
    if distro or all_envs:
        warnings = check_wsl_tools(distro) or warnings
    return warnings


def install(app, upgrade=False):
    require_herdr(app)
    keys = app / "keys.json"
    record = app / MANIFEST
    previous, legacy, built = {}, {}, None
    old_record = record.read_bytes() if check_path(record) else None
    if upgrade:
        if old_record is None:
            if not installed(app, "layouts/loopy.json") or not installed(app, "mods/loopy-projects/mod.json"):
                raise SystemExit("未找到已有的 Loopy，请先安装。")
            # Pre-manifest releases e442371 through e1c367e, including --font.
            # Only paths that changed since those releases need extra digests.
            legacy = json.loads((ROOT / "tools/legacy-files.json").read_text(encoding="utf-8"))
        else:
            data = json.loads(old_record)
            if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("files"), dict):
                raise SystemExit(f"无法识别安装记录，已停止更新。{record}")
            previous = data["files"]
            built = data.get("clipboard")
    else:
        for target in [record, app / "keys.json.bak-loopy", app / "layouts/loopy.json",
                       app / "themes/loopy-monokai.json", *(app / "mods" / name for name in MODS)]:
            if target.exists() or target.is_symlink():
                raise SystemExit(f"{target} 已存在，未覆盖任何文件。已有 Loopy 请用 --upgrade。")
        original = keys.read_bytes()
        merged = merge_keys(original).encode("utf-8")

    changes, inventory, conflicts = {}, {}, []
    for name, source, new in bundle():
        inventory[name] = new
        old = installed(app, name)
        if new == old:
            if name == PDF_EXE and os.name != "nt" and not (app / name).lstat().st_mode & stat.S_IXUSR:
                changes[name] = (source, old, new)
            continue
        known = legacy.get("NOTICE" if name.endswith("/NOTICE") else name, ())
        if old is not None and old != previous.get(name) and old not in known:
            conflicts.append(name)
        else:
            changes[name] = (source, old, new)
    if conflicts:
        raise SystemExit("以下文件已在本机修改或版本未知，未写入任何文件。请先备份并核对。\n" + "\n".join(conflicts))
    seed_settings(app, changes)
    if not upgrade:
        add_data(changes, "keys.json.bak-loopy", original)
        add_data(changes, "keys.json", merged, original)
    manifest = {"version": 1, "files": inventory}
    source = prepare_clipboard(app, changes, previous, built, inventory)
    if source:
        manifest["clipboard"] = source
        # Repair a verified earlier build without recompiling or mutating
        # the installed inode. A later publish failure restores its old mode.
        exe = app / CLIPBOARD_EXE
        if os.name != "nt" and CLIPBOARD_EXE not in changes and not exe.lstat().st_mode & stat.S_IXUSR:
            expected = inventory[CLIPBOARD_EXE]
            changes[CLIPBOARD_EXE] = (exe, expected, expected)
    updated = (json.dumps(manifest, sort_keys=True) + "\n").encode("utf-8")
    if updated != old_record:
        add_data(changes, MANIFEST, updated, old_record)
    publish(app, changes)
    if upgrade:
        print(f"已更新 Loopy 到 {app}。" if changes else "Loopy 已是当前版本。")
    else:
        print(f"已将 {len(MODS)} 个插件、主题、字体和布局安装到 {app}，打开 Herdr 后切换到 loopy 布局即可。")


def main(argv=None):
    parser = argparse.ArgumentParser(description="安装 Loopy 到 Windows 版 Herdr Desktop")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="仅检查 Herdr 当前模式的依赖，不安装或修改配置")
    mode.add_argument("--pi", action="store_true", help="仅安装或更新当前环境的 Pi 时间轴扩展")
    mode.add_argument("--font", action="store_true", help="仅给已有的 Loopy 布局安装 Lark Plus 字体和开关")
    mode.add_argument("--upgrade", action="store_true", help="增量更新 Loopy 和 Pi 时间轴扩展，保留快捷键与个人设置")
    parser.add_argument("--all", action="store_true", help="配合 --check 检查 Windows 和 WSL 两个环境")
    # Older unattended installs may still pass this flag.
    parser.add_argument("-y", "--yes", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.all and not args.check:
        parser.error("--all 只能与 --check 一起使用")
    try:
        if args.font:
            install_font(herdr_home())
        elif args.pi:
            if not local_node_available():
                print("[可选] 未找到 Node.js，使用 Pi 时间轴前请先安装。")
            if not install_pi(Path.home()):
                raise SystemExit("请先启动一次 Pi，并检查 ~/.pi/agent/extensions 目录。")
        else:
            if sys.version_info < (3, 9):
                raise SystemExit(f"当前 Python {sys.version.split()[0]} 版本过低，请使用 Python 3.9 或更高版本。")
            app = herdr_home()
            warnings = check_dependencies(app, all_envs=args.all, check_only=args.check)
            if warnings:
                print("如已安装相关工具，请检查对应环境的 PATH。")
            if args.check:
                print("检查完成，未安装或修改配置。")
                return
            if warnings:
                print("以上提示不影响 Loopy 安装，可稍后按需补装。")
            print("正在更新 Loopy…" if args.upgrade else "正在安装 Loopy…")
            install(app, upgrade=args.upgrade)
            sync_pi_profiles(app)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        action = "检查" if args.check else "安装"
        raise SystemExit(f"{action}失败，请检查 Windows 或 WSL 环境及配置文件。\n{error}")


if __name__ == "__main__":
    # Windows Python can otherwise send legacy code-page bytes to a WSL pipe.
    if os.name == "nt" and not os.environ.get("PYTHONIOENCODING"):
        for stream in (sys.stdout, sys.stderr):
            if hasattr(stream, "reconfigure") and not stream.isatty():
                stream.reconfigure(encoding="utf-8")
    main()
