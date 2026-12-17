"""Install Loopy into Windows Herdr Desktop from Windows or WSL."""

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent
MODS = ("better-icons", "file-editor", "project-search", "git-diff", "file-explorer", "loopy-usage", "loopy-projects")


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


def update_icons(app):
    relative = Path("mods/loopy-projects")
    target = app / relative
    if not (target / "mod.json").is_file():
        raise SystemExit("找不到已安装的 Loopy 项目侧栏，请先安装 Loopy。")
    # Stage both files first, so an incomplete checkout leaves the old pair intact.
    with tempfile.TemporaryDirectory(dir=app, prefix=".loopy-icons-") as tmp:
        names = ("loopy.png", "loopy.ico")
        for name in names:
            shutil.copyfile(ROOT / relative / name, Path(tmp) / name)
        for name in names:
            staged, current = Path(tmp) / name, target / name
            # Refreshing the Windows cache alone shouldn't hot-reload the sidebar.
            if not current.is_file() or current.read_bytes() != staged.read_bytes():
                staged.replace(current)
    print("已更新 Loopy 头像。")


def refresh_shortcuts():
    # PowerShell runs on the Windows desktop even when installation runs in WSL.
    script = (ROOT / "install-icons.ps1").read_text(encoding="utf-8")
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], check=True)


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
    parser.add_argument("--icons", action="store_true", help="只更新 Loopy 头像和 Windows 快捷方式图标")
    args = parser.parse_args()
    try:
        app = herdr_home()
        if args.icons:
            update_icons(app)
        else:
            install(app)
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        raise SystemExit(f"安装失败，请检查 Windows 或 WSL 环境及配置文件。\n{error}")
    try:
        refresh_shortcuts()
    except (OSError, subprocess.CalledProcessError):
        message = "头像已复制，但未能刷新 Windows 图标。请检查当前用户的 Herdr.lnk 快捷方式。"
        if args.icons:
            raise SystemExit(message) from None
        print(message)
