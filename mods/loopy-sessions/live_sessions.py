"""Identify local conversations in live Herdr terminals on demand."""

from collections import Counter, defaultdict
import json
import ntpath
import os
import re
import stat
from itertools import islice
from pathlib import Path

import json_store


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


def _resume(argv):
    # Never inspect shell source, prompt text, quoted commands or arbitrary
    # occurrences of a UUID. Only a direct invocation can identify the CLI.
    if not isinstance(argv, list) or not argv or not all(isinstance(x, str) for x in argv):
        return None
    if ntpath.basename(argv[0]).lower() in ("node", "node.exe"):
        argv = argv[1:]
    agent = argv and _tool(argv[0])
    if not agent:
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
        if json_store.ID.fullmatch(value) or (value.endswith(".jsonl") and len(value) <= 4096
                                              and not any(c in value for c in "\0\r\n")):
            return agent, value
    flags = {"codex": ("resume",), "claude": ("--resume", "-r", "--session-id"),
             "agy": ("--conversation", "-r")}
    if flag in flags.get(agent, ()) and _ID.fullmatch(value):
        return agent, value.lower()
    return None


def _pi_file_id(value, home):
    # Never trust an argv path or a UUID in its filename. Only open a Pi
    # log at the same depth as the history reader and verify its header.
    try:
        agent = Path(os.environ.get("PI_CODING_AGENT_DIR") or home / ".pi/agent")
        root = Path(os.environ.get("PI_CODING_AGENT_SESSION_DIR") or agent / "sessions").expanduser()
        path = Path(value)
        if root not in (path.parent, path.parent.parent) or path.name.startswith(("agent-", ".")):
            return None
        return (json_store.read("pi", path) or {}).get("id")
    except (RuntimeError, ValueError, OSError):
        return None


def _small(path, limit=65536):
    """Only read bounded regular metadata, never a pipe or reparse point."""
    try:
        if not json_store._safe_parents(path):
            return b""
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


def _process_tool(process):
    name = (process / "exe").readlink().name
    # agy updates itself in place. Linux follows the renamed executable
    # in /proc/PID/exe, while comm and the open presence lock stay put.
    # Recognize this only for a running process, never in a launch command.
    if name == "agy (deleted)" or re.fullmatch(r"agy\.[0-9]{19}\.old(?: \(deleted\))?", name):
        return "agy" if (process / "comm").read_bytes() == b"agy\n" else None
    return _tool(name)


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
                if not _process_tool(_PROC / str(pid)):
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
        if _process_tool(process) != agent:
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
                        ids.add(lock.stem.lower())
    except OSError:
        pass
    return ids


def _active(agent, address, pids, store):
    if agent == "pi":
        info = _record(store / "loopy-timeline" / (address + ".json"))
        # 'session' is the random IPC nonce, not Pi's conversation id.
        sid = info.get("conversationId")
        if isinstance(sid, str) and json_store.ID.fullmatch(sid) and _pid(info.get("pid")) and info["pid"] in pids:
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
                    ids.add(sid.lower())
            except (OSError, ValueError, IndexError):
                pass
        elif os.name != "nt":
            ids.update(_file_ids(agent, pid, store))
    return ids


def _codex_index(store):
    # Shared app-server clients do not own their individual writer locks.
    # As in Timeline, check the latest name per thread across the *whole*
    # index. A partial scan cannot establish uniqueness.
    data = _small(store / "session_index.jsonl", 4 * 1024 * 1024)
    names = {}
    for line in reversed(data.splitlines()):
        try:
            item = json.loads(line)
            if isinstance(item, dict) and isinstance(item.get("id"), str) and _ID.fullmatch(item["id"]):
                names.setdefault(item["id"].lower(), item.get("thread_name"))
        except (ValueError, RecursionError):
            pass
    index = defaultdict(set)
    for sid, title in names.items():
        if isinstance(title, str) and title.strip():
            index[title].add(sid)
    return index


def _observed(terminals, home, *, only=None, verified_pi=None):
    """Yield address, agent, IDs, required directory and ambiguity, once per terminal."""
    stores = {"codex": Path(os.environ.get("CODEX_HOME") or home / ".codex"),
              "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude"),
              "pi": home / ".pi" / "agent", "agy": home / ".gemini" / "antigravity-cli"}
    index = None
    for t in terminals:
        if not isinstance(t, dict):
            continue
        address = t.get("address")
        if not isinstance(address, str) or not re.fullmatch("t[0-9a-z]+", address) or t.get("state", "live") != "live":
            continue
        fg = t.get("foreground") or {}
        if not isinstance(fg, dict):
            continue
        command = _resume(fg.get("argv")) or _resume(t.get("argv"))
        agent = _tool(t.get("agent")) or _tool(fg.get("name")) or (command and command[0])
        if not agent or (only and only != agent):
            continue
        pids = _foreground(t)
        ids = _active(agent, address, pids, stores[agent]) if pids else set()
        if ids:
            # A CLI may have switched conversations after launching.
            if pids == _foreground(t):
                yield address, agent, ids, None, len(ids) != 1
        elif command:
            tool, value = command
            if tool != agent:
                continue
            if agent == "pi" and value.endswith(".jsonl"):
                if verified_pi is not None:
                    path, sid = verified_pi
                    value = sid if _same_path(value, path) else None
                else:
                    value = _pi_file_id(value, home)
            if value:
                yield address, agent, {value}, None, False
        elif agent == "codex":
            cwd = fg.get("cwd") or t.get("cwd")
            if not isinstance(cwd, str) or not os.path.isabs(cwd) or not isinstance(t.get("title"), str):
                continue
            shown = re.sub(r"^(?:[^\w\s]\ufe0f?|\[ [!.] \])\s+", "", t["title"].strip())
            title = re.sub(r" \| [^|]+$", "", shown).strip()
            if index is None:
                index = _codex_index(stores[agent])
            candidates = index.get(title)
            if candidates:
                generic = re.fullmatch(r"(?:openai )?codex(?: cli)?|继续|continue|resume|new (?:chat|thread)", title, re.I)
                yield address, agent, candidates, cwd, len(candidates) != 1 or bool(generic)


def running(terminals, *, home=None):
    """Map local addresses to uniquely identified sessions. Title matches
    include a mandatory cwd constraint to check against the history row.
    """
    observed = list(_observed(terminals, home or Path.home()))
    addresses = Counter(address for address, *_ in observed)
    owners = Counter((agent, sid) for _, agent, ids, _, _ in observed for sid in ids)
    result = {}
    for address, agent, ids, cwd, ambiguous in observed:
        if ambiguous or addresses[address] != 1:
            continue
        sid, = ids
        if owners[agent, sid] == 1:
            result[address] = {"agent": agent, "id": sid}
            if cwd:
                result[address]["cwd"] = cwd
    return result


def locate(agent, session_id, path, cwd, terminals, *, home=None):
    """Return one local address, ambiguity, or no known live match."""
    if agent not in {"codex", "claude", "pi", "agy"} or not session_id:
        return {}
    if agent != "pi":
        session_id = session_id.lower()
    found = set()
    inferred = set()
    possible = False
    for address, _, ids, required, ambiguous in _observed(
            terminals, home or Path.home(), only=agent, verified_pi=(path, session_id)):
        if session_id not in ids or (required and not _same_path(required, cwd)):
            continue
        if required:
            if ambiguous:
                possible = True
            else:
                inferred.add(address)
        elif ambiguous:
            return {"ambiguous": True}
        else:
            found.add(address)
    matches = found or inferred
    if len(matches) == 1:
        return {"address": matches.pop()}
    return {"ambiguous": True} if matches or possible else {}
