"""Install Loopy into Windows Herdr Desktop from Windows or WSL."""

import argparse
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
    parser.add_argument("--pi", action="store_true", help="仅安装当前环境的 Pi 时间轴扩展")
    args = parser.parse_args()
    try:
        if args.pi:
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
