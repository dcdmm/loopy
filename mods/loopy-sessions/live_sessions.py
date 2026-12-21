"""Associate one local conversation with an existing Herdr terminal on demand."""

import json
import ntpath
import os
import re
import stat
from itertools import islice
from pathlib import Path


_PROC = Path("/proc")
_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
_TOOLS = {"codex": "codex", "codex-cli": "codex", "openai-codex": "codex",
          "claude": "claude", "claude-code": "claude", "pi": "pi", "pi-coding-agent": "pi",
          "agy": "agy", "antigravity": "agy", "antigravity-cli": "agy"}


def _tool(name):
    if not isinstance(name, str):
        return None
    key = re.sub(r"\.(?:exe|cmd|js|mjs|cjs|ps1|sh)$", "", ntpath.basename(name).lower())
    return _TOOLS.get(key.replace(" ", "-"))


def _same_path(a, b):
    if not isinstance(a, str) or not a or not b:
        return False
    paths = ntpath if ntpath.splitdrive(a)[0] else os.path
    return paths.normcase(paths.normpath(a)) == paths.normcase(paths.normpath(b))


def _explicit(agent, argv, session_id, path):
    # Never inspect shell source, prompt text, quoted commands or arbitrary
    # occurrences of a UUID. Only a direct invocation can identify the CLI.
    if not isinstance(argv, list) or not argv or not all(isinstance(x, str) for x in argv):
        return None
    if ntpath.basename(argv[0]).lower() in ("node", "node.exe"):
        argv = argv[1:]
    if not argv or _tool(argv[0]) != agent:
        return None
    args = argv[1:]
    if agent == "codex":
        args = [s for s in args if s not in ("--no-daemon", "--no-alt-screen")]
    if agent == "agy" and len(args) == 1 and args[0].startswith("--conversation="):
        args = args[0].split("=", 1)
    if len(args) != 2:
        return None
    flag, value = args
    if agent == "pi" and flag == "--session":
        return _same_path(value, path) or value == session_id
    flags = {"codex": ("resume",), "claude": ("--resume", "-r", "--session-id"),
             "agy": ("--conversation", "-r")}
    if flag in flags.get(agent, ()) and _ID.fullmatch(value):
        return value.lower() == session_id.lower()
    return None


def _small(path, limit=65536):
    """Only read bounded regular metadata, never a pipe or reparse point."""
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            return b""
        if info.st_size <= limit:
            with path.open("rb") as f:
                data = f.read(limit + 1)
                if len(data) <= limit:
                    return data
    except OSError:
        pass
    return b""


def _record(path):
    try:
        record = json.loads(_small(path))
        return record if isinstance(record, dict) else {}
    except (ValueError, RecursionError):
        return {}


def _pid(value):
    return type(value) is int and 1 < value < 2**32


def _linux_info(pid):
    process = _PROC / str(pid)
    if process.stat().st_uid != os.getuid():
        raise ValueError()
    # Fields 5-8 (group, session, tty, foreground group) and 22 (start).
    row = (process / "stat").read_bytes().rsplit(b") ", 1)[1].split()
    return (*map(int, row[2:6]), int(row[19]))


def _foreground(terminal):
    """Follow a foreground Node launcher to the native CLI, not background jobs."""
    root = terminal.get("pid")
    front = (terminal.get("foreground") or {}).get("pid")
    if os.name == "nt":
        return {p for p in (front, root) if _pid(p)}
    try:
        if not _pid(root):
            return set()
        _, sid, tty, group, _ = _linux_info(root)
        if sid != root or not tty or not _pid(group):
            return set()
        found = set()
        pending = [group]
        for _ in range(8):
            if not pending:
                break
            pid = pending.pop()
            try:
                if _linux_info(pid)[:4] != (group, sid, tty, group):
                    continue
                found.add(pid)
                if not _tool((_PROC / str(pid) / "exe").readlink().name):
                    children = _PROC / str(pid) / "task" / str(pid) / "children"
                    pending.extend(int(p) for p in children.read_bytes().split()[:8])
            except (OSError, ValueError, IndexError):
                continue
        return found
    except (OSError, ValueError, IndexError):
        return set()


def _start(pid):
    if os.name != "nt":
        return str(_linux_info(pid)[-1])
    # Claude's PID records store process creation in Windows file-time ticks.
    import ctypes as c
    kernel = c.WinDLL("kernel32")
    kernel.OpenProcess.restype = c.c_void_p
    handle = c.c_void_p(kernel.OpenProcess(0x1000, False, pid))  # QUERY_LIMITED_INFORMATION
    if handle:
        try:
            times = [c.c_ulonglong() for _ in range(4)]
            if kernel.GetProcessTimes(handle, *(c.byref(t) for t in times)):
                return str(times[0].value)
        finally:
            kernel.CloseHandle(handle)
    return None


def _file_ids(agent, pid, store):
    # Lock files often remain on disk after exit. Require an open handle
    # in the foreground process and match the whole path, not just its name.
    ids = set()
    directory = store / ("presence" if agent == "agy" else "thread-writer-locks")
    try:
        process = _PROC / str(pid)
        if _tool((process / "exe").readlink().name) != agent:
            return ids
        with os.scandir(process / "fd") as fds:
            for fd in islice(fds, 1024):
                try:
                    link = os.readlink(fd.path)
                except OSError:
                    continue
                if link.endswith(".lock"):
                    lock = Path(link)
                    if lock.parent == directory and _ID.fullmatch(lock.stem):
                        ids.add(lock.stem)
    except OSError:
        pass
    return ids


def _active(agent, address, pids, store):
    if agent == "pi":
        info = _record(store / "loopy-timeline" / (address + ".json"))
        # 'session' is the random IPC nonce, not Pi's conversation id.
        sid = info.get("conversationId")
        if isinstance(sid, str) and _pid(info.get("pid")) and info["pid"] in pids:
            return {sid}
        return set()
    ids = set()
    for pid in pids:
        if agent == "claude":
            info = _record(store / "sessions" / (str(pid) + ".json"))
            sid = info.get("sessionId")
            try:
                if (info.get("pid") == pid and isinstance(sid, str) and _ID.fullmatch(sid)
                        and info.get("procStart") and info["procStart"] == _start(pid)):
                    ids.add(sid)
            except (OSError, ValueError, IndexError):
                pass
        elif os.name != "nt":
            ids.update(_file_ids(agent, pid, store))
    return ids


def _codex_title(store, session_id):
    # Shared app-server clients do not own their individual writer locks.
    # As in Timeline, check the latest name per thread across the *whole*
    # index. A partial scan cannot establish uniqueness.
    data = _small(store / "session_index.jsonl", 4 * 1024 * 1024)
    names = {}
    for line in reversed(data.splitlines()):
        try:
            item = json.loads(line)
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                names.setdefault(item["id"], item.get("thread_name"))
        except (ValueError, RecursionError):
            pass
    title = names.get(session_id)
    if not isinstance(title, str) or not title.strip():
        return "", False
    generic = re.fullmatch(r"(?:openai )?codex(?: cli)?|继续|continue|resume|new (?:chat|thread)", title, re.I)
    return title, not generic and sum(name == title for name in names.values()) == 1


def locate(agent, session_id, path, cwd, terminals, *, home=None):
    """Return one local address, ambiguity, or no known live match."""
    if agent not in {"codex", "claude", "pi", "agy"} or not session_id:
        return {}
    home = home or Path.home()
    store = {"codex": Path(os.environ.get("CODEX_HOME") or home / ".codex"),
             "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude"),
             "pi": home / ".pi" / "agent", "agy": home / ".gemini" / "antigravity-cli"}[agent]
    found = set()
    inferred = set()
    possible = False
    title = None
    for t in terminals:
        if not isinstance(t, dict):
            continue
        address = t.get("address")
        if not isinstance(address, str) or not re.fullmatch("t[0-9a-z]+", address) or t.get("state", "live") != "live":
            continue
        fg = t.get("foreground") or {}
        if not isinstance(fg, dict):
            continue
        reported = _tool(t.get("agent")) or _tool(fg.get("name"))
        if reported and reported != agent:
            continue
        explicit = _explicit(agent, fg.get("argv"), session_id, path)
        if explicit is None:
            explicit = _explicit(agent, t.get("argv"), session_id, path)
        if not reported and explicit is None:
            continue
        pids = _foreground(t)
        ids = _active(agent, address, pids, store) if pids else set()
        if ids:
            # A CLI may have switched conversations after launching.
            if session_id in ids and pids == _foreground(t):
                if len(ids) != 1:
                    return {"ambiguous": True}
                found.add(address)
        elif explicit:
            found.add(address)
        elif explicit is None and agent == reported == "codex" and _same_path(fg.get("cwd") or t.get("cwd"), cwd):
            if title is None:
                title, unique = _codex_title(store, session_id)
            shown = re.sub(r"^(?:[^\w\s]\ufe0f?|\[ [!.] \])\s+", "", str(t.get("title") or "").strip())
            if title and re.sub(r" \| [^|]+$", "", shown).strip() == title:
                if unique:
                    inferred.add(address)
                else:
                    possible = True
    matches = found or inferred
    if len(matches) == 1:
        return {"address": matches.pop()}
    return {"ambiguous": True} if matches or possible else {}
