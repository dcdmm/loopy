"""Install Loopy into Windows Herdr Desktop from Windows or WSL."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent
MODS = ("better-icons", "file-editor", "project-search", "git-diff", "file-explorer",
        "loopy-usage", "loopy-projects", "loopy-timeline")
PI_EXTENSION = ROOT / "pi/loopy-timeline.js"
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


def merge_keys(keys):
    current = json.loads(keys.read_text(encoding="utf-8-sig"))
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


def add_fonts(app, stage):
    # Only Herdr loads this directory. Verify both faces and the license before
    # publishing anything, including on a machine with existing private fonts.
    fonts = app / "fonts"
    if fonts.is_symlink() or (fonts.exists() and not fonts.is_dir()):
        raise SystemExit(f"无法使用 Herdr 私有字体目录 {fonts}")
    pending = []
    for name, expected in FONT_FILES.items():
        source, target = ROOT / "fonts" / name, fonts / name
        if not source.is_file() or font_digest(source) != expected:
            raise SystemExit(f"字体包缺失或损坏，请重新下载完整仓库。{name}")
        if target.is_symlink() or target.exists():
            if target.is_symlink() or not target.is_file() or font_digest(target) != expected:
                raise SystemExit(f"已有同名文件且内容不同，已停止安装。{target}")
            continue
        shutil.copyfile(source, stage / name)
        pending.append(target)
    fonts.mkdir(exist_ok=True)
    for target in pending:
        (stage / target.name).rename(target)


def install_font(app):
    """Upgrade an existing Loopy layout without reinstalling mods or shortcuts."""
    layout = app / "layouts/loopy.json"
    if layout.is_symlink() or not layout.is_file():
        raise SystemExit(f"请先安装 Loopy，未找到可更新的布局 {layout}")
    original = layout.read_bytes()
    current = json.loads(original.decode("utf-8-sig"))
    if not isinstance(current, dict) or current.get("id") != "root":
        raise SystemExit(f"无法识别 Loopy 布局，已保留原文件。{layout}")
    option = json.loads((ROOT / "layouts/loopy.json").read_text(encoding="utf-8"))["options"]["loopy_font"]
    options = current.setdefault("options", {})
    if not isinstance(options, dict) or ("loopy_font" in options and options["loopy_font"] != option):
        raise SystemExit(f"布局选项冲突，已保留原文件。{layout}")

    with tempfile.TemporaryDirectory(dir=app, prefix=".loopy-") as tmp:
        stage = Path(tmp)
        update = "loopy_font" not in options
        if update:
            options["loopy_font"] = option
            data = json.dumps(current, ensure_ascii=False, indent=2) + "\n"
            (stage / layout.name).write_text(data, encoding="utf-8")
        add_fonts(app, stage)
        if update:
            if layout.read_bytes() != original:
                raise SystemExit("布局已被修改，请退出 Herdr 后重试。")
            (stage / layout.name).replace(layout)
    print("Loopy Lark Plus SC 已就绪，可在 Settings → Look 中切换。")


def install_pi(profile):
    # Pi discovers personal extensions in the environment where the CLI runs.
    agent = profile / ".pi/agent"
    if not agent.is_dir():
        return False
    dest = agent / "extensions" / PI_EXTENSION.name
    source = PI_EXTENSION.read_bytes()
    dest.parent.mkdir(exist_ok=True)
    if dest.is_symlink() or dest.exists():
        if dest.is_symlink() or not dest.is_file() or dest.read_bytes() != source:
            print(f"已保留现有的 {dest}，跳过 Pi 时间轴扩展。")
            return False
    else:
        with dest.open("xb") as stream:
            stream.write(source)
    print(f"Pi 时间轴扩展已就绪 {dest}，已打开的 Pi 可用 /reload 加载。")
    return True


def pi_profiles(app):
    yield app.parent.parent  # Windows user profile
    if os.name != "nt":
        yield Path.home()
    elif (app / "settings.json").is_file():
        settings = json.loads((app / "settings.json").read_text(encoding="utf-8-sig"))
        distro = settings.get("wsl")
        if isinstance(distro, str) and distro:
            path = subprocess.check_output(
                ["wsl.exe", "--distribution", distro, "--exec", "sh", "-c", 'wslpath -w "$HOME"'],
                encoding="utf-8", timeout=15,
            ).strip()
            if path:
                yield Path(path)


def install(app):
    keys = app / "keys.json"
    backup = app / "keys.json.bak-loopy"
    layout = app / "layouts/loopy.json"
    theme = app / "themes/loopy-monokai.json"
    if not keys.is_file() or not layout.parent.is_dir():
        raise SystemExit(f"找不到 Herdr 配置，请先启动一次 Herdr 并确认路径 {app}")
    for target in [backup, layout, theme, *(app / "mods" / name for name in MODS)]:
        if target.exists() or target.is_symlink():
            raise SystemExit(f"{target} 已存在，已停止安装，未覆盖任何文件。")

    icons = ROOT / "mods/better-icons"
    if not (icons / "icons.json").is_file() or not any((icons / "icons").glob("*.svg")):
        raise SystemExit("图标不完整，请下载完整仓库。")

    # Finish copying the icon pack and preparing the merged keys before publishing.
    with tempfile.TemporaryDirectory(dir=app, prefix=".loopy-") as tmp:
        stage = Path(tmp)
        (stage / "keys.json").write_text(merge_keys(keys), encoding="utf-8")
        shutil.copyfile(ROOT / "themes" / theme.name, stage / theme.name)
        shutil.copyfile(ROOT / "layouts/loopy.json", stage / "loopy.json")
        for name in MODS:
            source = ROOT / "mods" / name
            if not all((source / f).is_file() for f in ("mod.json", "main.js")):
                raise SystemExit(f"模块 {name} 不完整，请下载完整仓库。")
            dest = stage / name
            shutil.copytree(source, dest, ignore=shutil.ignore_patterns("__pycache__", "gpui-kit.d.ts", "jsconfig.json"))
            for notice in ("LICENSE", "NOTICE"):
                shutil.copyfile(ROOT / notice, dest / notice)

        add_fonts(app, stage)
        (app / "mods").mkdir(exist_ok=True)
        theme.parent.mkdir(exist_ok=True)
        shutil.copyfile(keys, backup)
        for name in MODS:
            (stage / name).rename(app / "mods" / name)
        (stage / theme.name).rename(theme)
        (stage / "loopy.json").rename(layout)
        (stage / "keys.json").replace(keys)
    print(f"已安装到 {app}，打开 Herdr 后切换到 loopy 布局即可。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="安装 Loopy 到 Windows 版 Herdr Desktop")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--pi", action="store_true", help="仅安装当前环境的 Pi 时间轴扩展")
    mode.add_argument("--font", action="store_true", help="仅给已有的 Loopy 布局安装 Lark Plus 字体和开关")
    args = parser.parse_args()
    try:
        if args.font:
            install_font(herdr_home())
        elif args.pi:
            if not install_pi(Path.home()):
                raise SystemExit("请先启动一次 Pi，并检查 ~/.pi/agent/extensions 目录。")
        else:
            app = herdr_home()
            install(app)
            try:
                for profile in pi_profiles(app):
                    install_pi(profile)
            except (OSError, subprocess.SubprocessError, ValueError) as error:
                print(f"Pi 扩展未全部安装，可在对应环境运行 install.py --pi。{error}")
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise SystemExit(f"安装失败，请检查 Windows 或 WSL 环境及配置文件。\n{error}")
