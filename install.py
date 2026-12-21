"""Install Loopy into Windows Herdr Desktop from Windows or WSL."""

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent
MODS = ("better-icons", "file-editor", "project-search", "git-diff", "file-explorer",
        "loopy-usage", "loopy-projects", "loopy-timeline", "loopy-sessions")
PI_EXTENSION = ROOT / "pi/loopy-timeline.js"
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
DEFAULT_EXCLUDES = {f"**/{name}": True for name in ("__pycache__", ".idea", ".ipynb_checkpoints", "out", "target")}
DEFAULT_TRASH = {"autoClean": True, "retentionDays": 30, "maxSizeGB": 5, "intervalDays": 1}
FONT_FILES = {
    "LoopyLarkPlusSC-OFL.txt": "d204b8f64bd4160f3e69bab087a6f9828841e903d7f7a897645cb897029e0f9f",
    "LoopyLarkPlusSC-Regular.ttf": "7f84ae0be33e6b7945bceca0407f3677beb92f7fe45867a7dae250e1bf415bde",
    "LoopyLarkPlusSC-Bold.ttf": "f7c04b2e052a25e7a73abeddfdf116740423432ad2669ce45da18e3f94b4029b",
}


def herdr_home():
    if os.name == "nt":
        profile = os.environ["USERPROFILE"]
    else:
        # Even in WSL mode the desktop app reads the Windows user's config.
        win_home = subprocess.check_output(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
             "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $env:USERPROFILE"],
            encoding="utf-8-sig",
        ).strip()
        profile = subprocess.check_output(
            ["wslpath", "-u", win_home], encoding="utf-8"
        ).strip()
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
    if path.suffix not in (".bash", ".exe") and path.name not in (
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
            if name == CLIPBOARD_EXE and os.name != "nt" and not dest.stat().st_mode & stat.S_IXUSR:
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
            create_only = old is None and name in (PI_TARGET, CLIPBOARD_EXE)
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


def pi_profiles(app):
    yield app.parent.parent  # Windows user profile
    if os.name != "nt":
        yield Path.home()
    elif (app / "settings.json").is_file():
        settings = json.loads((app / "settings.json").read_text(encoding="utf-8-sig"))
        distro = settings.get("wsl") if isinstance(settings, dict) else None
        if isinstance(distro, str) and distro:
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


def install(app, upgrade=False):
    keys = app / "keys.json"
    record = app / MANIFEST
    if not check_path(app, directory=True) or not check_path(keys) or not check_path(app / "layouts", directory=True):
        raise SystemExit(f"找不到 Herdr 配置，请先启动一次 Herdr 并确认路径 {app}")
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
        print(f"已安装到 {app}，打开 Herdr 后切换到 loopy 布局即可。")


def main(argv=None):
    parser = argparse.ArgumentParser(description="安装 Loopy 到 Windows 版 Herdr Desktop")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--pi", action="store_true", help="仅安装或更新当前环境的 Pi 时间轴扩展")
    mode.add_argument("--font", action="store_true", help="仅给已有的 Loopy 布局安装 Lark Plus 字体和开关")
    mode.add_argument("--upgrade", action="store_true", help="增量更新 Loopy 和 Pi 时间轴扩展，保留快捷键与个人设置")
    args = parser.parse_args(argv)
    try:
        if args.font:
            install_font(herdr_home())
        elif args.pi:
            if not install_pi(Path.home()):
                raise SystemExit("请先启动一次 Pi，并检查 ~/.pi/agent/extensions 目录。")
        else:
            app = herdr_home()
            install(app, upgrade=args.upgrade)
            sync_pi_profiles(app)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise SystemExit(f"安装失败，请检查 Windows 或 WSL 环境及配置文件。\n{error}")


if __name__ == "__main__":
    main()
