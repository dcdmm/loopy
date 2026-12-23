"""Local, read-only session requests. No history database or stored transcripts."""
import json
import os
import sys

# Herdr invokes this file with -I -B -S. Launch the reusable reader before
# importing its adapters here. Fall back to a one-shot scan if it fails.
if __name__ == "__main__":
    sys.path.append(os.path.dirname(os.path.abspath(__file__)))
    try:
        params = json.loads(sys.argv[1])
    except (IndexError, ValueError, RecursionError):
        params = None
    if isinstance(params, dict) and params.get("op") == "list" and params.get("reuse"):
        try:
            from list_worker import start
            first = start(params)
        except (OSError, ValueError, ImportError):
            pass
        else:
            print(json.dumps(first, ensure_ascii=True, separators=(",", ":")))
            sys.exit()

import hashlib
import re
import stat
import time
from pathlib import Path

import json_store
import latest

AGENTS = ("codex", "claude", "pi", "agy")
PAGE = 100
TURNS = 10
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]")
INVALID = (OSError, ValueError, TypeError, KeyError, RecursionError, OverflowError)


def clean(text):
    return CONTROL.sub("", text).strip()


def local(path):
    if not isinstance(path, str) or not path or len(path) > 4096 or any(c in path for c in "\n\r\0"):
        return None
    if os.name == "nt":
        path = path.replace("/", "\\")
        if path.startswith("\\\\?\\"):
            path = path[4:]
        # Never access network shares, devices or alternate data streams.
        if not re.match(r"^[a-zA-Z]:\\", path) or ":" in path[2:]:
            return None
    if not os.path.isabs(path):
        return None
    return os.path.normpath(path)


def project(cwd):
    """Use the nearest Git worktree, including a worktree's .git file."""
    folder = local(cwd)
    if not folder:
        return None
    root = Path(folder)
    for parent in (root, *root.parents):
        if (parent / ".git").exists():
            return parent
    return root


class SearchCancelled(Exception):
    pass


def cancellation(gate, interrupted=None):
    if not isinstance(gate, str) or not json_store.UUID.fullmatch(gate):
        return None
    if interrupted is None:
        signal = Path(__file__).absolute().parents[2] / "data" / ("loopy-sessions-cancel-" + gate)
        interrupted = signal.is_dir
    due = 0

    def check():
        nonlocal due
        now = time.monotonic()
        if now >= due:
            # The signal can be across the Windows/WSL filesystem boundary.
            due = now + 0.025
            try:
                if interrupted():
                    raise SearchCancelled
            except OSError:
                pass  # A missing or unreadable signal must not break search.

    return check


def inventory(home, agents, *, versions=None, previous=None, check=None, selected=None, thread_ids=None):
    for agent in agents:
        try:
            if agent == "codex":
                import codex_store
            if agent == "agy":
                import agy_store
            # New Codex releases can store an entire conversation in
            # SQLite. Prefer that projection, with one row per thread even
            # if there is also a legacy JSONL rollout.
            threads = {r["id"]: r for r in codex_store.records(home, ids=thread_ids)} if agent == "codex" else {}
            paired = set()
            paths = selected
            if paths is None:
                paths = agy_store.candidates(home) if agent == "agy" else json_store.entries(agent, home)
            for i, entry in enumerate(paths):
                if check and i % 64 == 0:
                    check()
                try:
                    if selected is not None or agent == "agy":
                        name, info = str(entry), entry.lstat()
                    else:
                        name = entry.path
                        # Windows supplies size and time with the directory
                        # listing, but a snapshot comparison also needs file IDs.
                        info = (os.lstat(name) if os.name == "nt" and versions
                                else entry.stat(follow_symlinks=False))
                    if (not stat.S_ISREG(info.st_mode) or not info.st_size or
                            getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                        continue
                    # UI requests use an opaque key. The path is always looked
                    # up again inside the selected agent's own session store.
                    sql = None
                    if threads or paired:
                        suffix = entry.name.removesuffix(".jsonl")[-36:]
                        if suffix in paired:
                            continue
                        sql = threads.pop(suffix, None)
                        if sql:
                            paired.add(suffix)
                    old = previous.get((agent, name)) if previous and not sql else None
                    path = old[3] if old else Path(name)
                    if versions and not sql and (agent, path) in versions:
                        versions[agent, path] = info
                    modified = sql["updated"] * 1000000 if sql else info.st_mtime_ns
                    if old and old[0] == modified:
                        yield old
                        continue
                    token = "codex:" + sql["id"] if sql else str(path)
                    key = hashlib.sha256(os.fsencode(token)).hexdigest()[:32]
                    yield (modified, key, agent, path, sql)
                except INVALID:
                    continue
            for sid, sql in threads.items():
                key = hashlib.sha256(os.fsencode("codex:" + sid)).hexdigest()[:32]
                yield (sql["updated"] * 1000000, key, agent, None, sql)
        except INVALID:
            continue


class ListIndex:
    """Reuse verified file rows and their order between requests from one panel."""
    MAX_FILES = 16384
    REBUILD = 120

    def __init__(self):
        self.files = {}
        self.references = {}
        self.home = None
        self.rows = self.ordered = None
        self.until = 0

    def collect(self, home, stores, versions, check):
        now = time.monotonic()
        if now >= self.until or home != self.home:
            self.files.clear()
            self.references.clear()
            self.home = home
            self.rows = self.ordered = None
            self.until = now + self.REBUILD
        rows = list(inventory(home, stores, versions=versions, previous=self.files, check=check))
        if rows == self.rows:
            return self.ordered
        ordered = sorted(rows, key=lambda it: it[:2], reverse=True)
        # SQL rows can contain prompts. Always project them afresh and
        # retain only filesystem metadata for the last listing.
        self.files = {}
        self.rows = self.ordered = None
        if len(rows) <= self.MAX_FILES:
            self.files = {(row[2], str(row[3])): row for row in rows if row[4] is None}
            if len(self.files) == len(rows):
                self.rows, self.ordered = rows, ordered
        return ordered

    def remember(self, agent, key, path, sid):
        # Retain only locations and IDs of rows actually sent to this panel.
        if len(self.references) >= self.MAX_FILES:
            self.references.clear()
        self.references[agent, key] = path, sid


def _listed_file(path):
    try:
        if path and json_store._safe_parents(path):
            info = path.lstat()
            return stat.S_ISREG(info.st_mode) and info.st_size and not json_store._reparse(info)
    except OSError:
        pass
    return False


def resolve(home, wanted, index=None):
    """Use only locations from this reader's own list, never paths from the UI."""
    agents = {agent for agent, _ in wanted}
    if not index or index.home != home or time.monotonic() >= index.until:
        yield from inventory(home, agents)
        return
    for agent in agents:
        refs = [index.references.get(pair) for pair in wanted if pair[0] == agent]
        if not all(refs):
            yield from inventory(home, (agent,))
            continue
        # Recheck the parents and use the normal file and SQL validation.
        # A moved or previously SQL-only Codex thread can acquire a new rollout.
        paths = [path for path, _ in refs]
        if not all(_listed_file(path) for path in paths):
            paths = None
        ids = tuple(sid for _, sid in refs) if agent == "codex" else None
        yield from inventory(home, (agent,), selected=paths, thread_ids=ids)


def snippets(req, home, index=None):
    return latest.batch(req, home, resolve, read, local, clean, index=index)


def read(agent, path, sql, full=False, *, latest=False, delegation=False):
    if sql:
        if not full:
            return sql
        import codex_store
        item = codex_store.read(sql, full=True, latest=latest, delegation=delegation)
        if item and item.get("messages"):
            return item
        legacy = json_store.read(agent, path, full=True, latest=latest, delegation=delegation) if path else None
        if legacy and legacy["id"] == sql["id"]:
            return {**sql, "messages": legacy["messages"]}
        # An index-only thread has a first prompt, but no verified last turn.
        return None if latest else codex_store.read(sql)
    if agent == "agy":
        import agy_store
        return agy_store.read(path, full=full, latest=latest, delegation=delegation)
    return json_store.read(agent, path, full=full, latest=latest, delegation=delegation)


def snippet(agent, path, sql, needle):
    if agent != "agy" and not sql:
        return json_store.search(agent, path, needle)
    for msg in (read(agent, path, sql, True) or {}).get("messages", []):
        text = msg["text"]
        i = text.casefold().find(needle)
        if i >= 0:
            return text[max(i - 42, 0):i + 158]
    return None


def list_stamp(entries, root, stores, limit, pins):
    # Bind the first page to its filters and the whole sorted inventory,
    # including pins and older rows beyond the first page. No extra stat calls.
    filters = [str(root) if root else None, stores, limit, sorted(pins)]
    stamp = hashlib.sha256(json.dumps(filters).encode())
    for modified, key, agent, path, sql in entries:
        stamp.update(f"{modified}:{key}:{agent}\n".encode())
        if sql:
            # The Codex index can rename or move a thread without a new turn.
            stamp.update(json.dumps([sql["cwd"], sql["title"], path is not None]).encode())
    return stamp.hexdigest()[:32]


def scan(req, home, *, cache=None, index=None, interrupted=None):
    try:
        return _scan(req, home, cache, index, interrupted)
    except SearchCancelled:
        return {"rows": [], "cancelled": True}


def _scan(req, home, cache, index, interrupted):
    root = project(req.get("cwd")) if req.get("scope") == "project" else None
    if req.get("scope") == "project" and root is None:
        return {"error": "Select a local project first."}
    query = req.get("query", "").strip().casefold()
    if len(query) > 256:
        return {"error": "Search up to 256 characters."}
    check = cancellation(req.get("cancel"), interrupted) if query else None
    if check:
        check()
    agent = req.get("agent")
    stores = (agent,) if agent in AGENTS else AGENTS
    names = set(req.get("nameMatches", []))
    limit = req.get("limit")
    if type(limit) is not int or not 0 < limit <= PAGE:
        limit = PAGE
    latest_limit = req.get("latestLimit")
    if type(latest_limit) is not int or not 0 < latest_limit <= latest.MAX_ROWS:
        latest_limit = 0
    samples = []
    before = req.get("before")
    # A pin is a hint into our own inventory, never a caller-supplied path.
    # After the first page only open the remaining pins, keeping its cursor
    # intact so later pages (e.g. Done) can still visit the intervening rows.
    wanted = req.get("pinned")
    pins = {k for k in wanted if isinstance(k, str)} if (
        isinstance(wanted, list) and not (before or query)) else set()
    ordinary = 0
    rows = []
    more = None
    # Budget the actual message reads separately so a slow directory
    # cannot force one row per process.
    versions = dict.fromkeys(cache.entries) if query and cache is not None else None
    entries = (index.collect(home, stores, versions, check) if index is not None else
               sorted(inventory(home, stores, versions=versions, check=check), key=lambda it: it[:2], reverse=True))
    if versions is not None:
        file_count = sum(1 for _, _, kind, _, sql in entries if not sql and kind in json_store.STORES)
        cache.prepare(versions, stores, file_count)
        del versions
    result = {"rows": rows, "root": str(root) if root else None}
    if not query and not before:
        result["stamp"] = list_stamp(entries, root, stores, limit, pins)
        if req.get("since") == result["stamp"]:
            return {"unchanged": True, "stamp": result["stamp"]}
    # The viewport is only a delivery boundary within the same logical page.
    # Keep it out of the stamp so a full refresh recognizes unchanged data.
    head = req.get("headLimit")
    first_screen = type(head) is int and 0 < head <= latest.MAX_ROWS and not (query or pins)
    started = time.monotonic()
    end = started + (1.3 if query else 0.55)
    if first_screen:
        limit = min(limit, head)
    last = None
    for i, entry in enumerate(entries):
        if check and i % 8 == 0:
            check()
        modified, key, agent, path, sql = entry
        if before and (modified, key) >= (int(before[0]), before[1]):
            continue
        if last and (more or ordinary >= limit or time.monotonic() >= end):
            more = last
            if not pins:
                break
            if key not in pins:
                continue
        else:
            last = [str(modified), key]
        pinned = key in pins
        pins.discard(key)
        try:
            cacheable = query and cache is not None and not sql and agent in json_store.STORES
            if cacheable:
                item, source = cache.read(agent, path)
            else:
                item = read(agent, path, sql)
            if not item:
                continue
            cwd = local(item.get("cwd"))
            if not cwd or (root and root != Path(cwd) and root not in Path(cwd).parents):
                continue
            sid = item["id"]
            if not isinstance(sid, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", sid):
                continue
            title = " ".join(clean(item["title"]).split())[:240]
            if not title:
                continue
            match = ""
            if query and agent + "/" + sid not in names and query not in (title + "\n" + cwd + "\n" + sid).casefold():
                match = (cache.search(agent, path, source, query) if cacheable
                         else snippet(agent, path, sql, query))
                if not match:
                    continue
                match = " ".join(clean(match).split())[:210]
            rows.append(dict(key=key, id=sid, agent=agent, title=title, match=match, cwd=cwd,
                             updated=modified // 1000000))
            if index is not None:
                index.remember(agent, key, path, sid)
            if len(rows) <= latest_limit and not match:
                samples.append((rows[-1], entry))
            if not pinned:
                ordinary += 1
                if first_screen and ordinary == 1:
                    # Return useful rows early in a sparse project, without
                    # turning a run of non-matches into many empty requests.
                    end = started + 0.060
        except INVALID:
            continue
    result["before"] = more
    # Reuse only entries accepted on this page. Read snippets after fixing
    # the cursor so optional work never reduces the number of rows returned.
    if latest_limit:
        result["latest"] = latest.summaries(samples, read, local, clean, inline=True)
    return result


def preview(item, req):
    messages = [m for m in item.get("messages", []) if m.get("role") in ("assistant", "user")
                and isinstance(m.get("text"), str) and m["text"].strip()]
    total = len(messages)
    quote = req.get("quote")
    if quote == "latest":
        # The newest item can be an unanswered prompt. Only a visible
        # assistant reply is eligible, never the one-line list summary.
        for i in range(total - 1, -1, -1):
            if messages[i]["role"] == "assistant":
                text = clean(messages[i]["text"].replace("\r\n", "\n"))
                if not text:
                    continue
                if len(text) > 12000:
                    return {"error": "Latest reply exceeds 12,000 characters. Select a shorter excerpt."}
                return {"start": i, "messages": [{"role": "assistant", "text": text}]}
        return {"error": "No assistant reply in this session yet."}
    first = req.get("start")
    query = req.get("query", "").casefold()
    if first is None:
        hit = next((i for i, m in enumerate(messages) if query and query in m["text"].casefold()), None)
        first = max(0, total - TURNS) if hit is None else max(0, hit - 1)
    first = min(max(0, int(first)), max(total - 1, 0))
    turns = []
    for msg in messages[first:first + TURNS]:
        text = clean(msg["text"].replace("\r\n", "\n"))
        # Only an explicit selection page can carry complete messages.
        # Never pass a shortened hover preview off as the original.
        if quote == "select" and text and len(text) <= 12000:
            turns.append({"role": msg["role"], "text": text})
            continue
        if len(text) > 3200:
            match = text.casefold().find(query) if query else 0
            pos = max(0, match - 240)
            text = ("…" if pos else "") + text[pos:pos + 3200] + ("…" if len(text) > pos + 3200 else "")
        turns.append({"role": msg["role"], "text": text, **({"unavailable": True} if quote == "select" else {})})
    return {"messages": turns, "start": first, "total": total,
            "earlier": max(0, first - TURNS) if first else None,
            "later": first + TURNS if first + TURNS < total else None}


def wait_for_click(gate):
    # Only an empty signal in Herdr's own data directory. A hover that
    # doesn't become a click expires without looking up any processes.
    if not isinstance(gate, str) or not json_store.UUID.fullmatch(gate):
        return False
    signal = Path(__file__).absolute().parents[2] / "data" / ("loopy-sessions-jump-" + gate)
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        if signal.is_dir():
            return True
        time.sleep(0.012)
    return False


def request(req, home, *, index=None):
    mode = req.get("op")
    if mode == "delegation-replies":
        from peer_result import delegation_replies
        return delegation_replies(home, req)
    if mode == "peer-answer":
        from peer_result import wait_answer
        text = wait_answer(home, req.get("agent"), req.get("token"), req.get("since"),
                           expected_id=req.get("id"), max_chars=10000)
        return {"answer": text}
    if mode == "list":
        return scan(req, home)
    if mode == "latest":
        return snippets(req, home, index)
    if mode == "running":
        from live_sessions import running
        gate = req.get("gate")
        if gate is not None and not wait_for_click(gate):
            return {}
        matches = running(req.get("terminals", []), home=home)
        if req.get("verifyFolders") and any("cwd" in m for m in matches.values()):
            import codex_store
            # A saved custom name outlives its pane. Check inferred Codex
            # matches against the index even while the history view is closed.
            indexed = {r["id"]: local(r["cwd"]) for r in codex_store.records(home)}
            matches = {address: m for address, m in matches.items() if "cwd" not in m or
                       (indexed.get(m["id"]) and Path(indexed[m["id"]]) == Path(m["cwd"]))}
        return {"running": matches, "confirmed": gate} if gate else {"running": matches}
    agent = req.get("agent")
    if mode not in ("preview", "resume") or agent not in AGENTS or not isinstance(req.get("key"), str):
        return {"error": "Unknown session request."}
    # A preview may reuse the list's location, never its message contents.
    # A resume still requires a fresh inventory and terminal check.
    entries = (resolve(home, [(agent, req.get("key"))], index) if mode == "preview"
               else inventory(home, (agent,)))
    for _, key, _, path, sql in entries:
        if key != req.get("key"):
            continue
        item = read(agent, path, sql, mode == "preview")
        if not item or item.get("id") != req.get("id") or local(item.get("cwd")) != req.get("cwd"):
            break
        if mode == "preview":
            return preview(item, req)
        from live_sessions import locate
        cwd, sid = local(item["cwd"]), item["id"]
        if not cwd or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", sid):
            break
        live = locate(agent, sid, path, cwd, req.get("terminals", []), home=home)
        if live:
            return live
        if not os.path.isdir(cwd):
            return {"error": "The original folder is no longer available."}
        # The Javascript caller constructs fixed argv, never a command from
        # the transcript. Pi requires the actual file, even after a rename.
        return {"ready": True, "file": str(path) if agent == "pi" else None}
    return {"error": "Session changed or was removed. Refresh the list."}


if __name__ == "__main__":
    try:
        if not isinstance(params, dict):
            raise ValueError
        result = request(params, Path.home())
    except INVALID:
        result = {"error": "Could not read this session."}
    print(json.dumps(result, ensure_ascii=True, separators=(",", ":")))
