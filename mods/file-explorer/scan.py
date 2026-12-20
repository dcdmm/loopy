"""List open folders in one process, plus a bounded look-ahead for the next click."""

import json
import os
import re
import stat
import sys
import time
from collections import deque


# Keep these in sync with the tree's display limits. One extra name signals truncation.
PER_FOLDER, TOTAL = 500, 5000
SKIP = {"node_modules", "vendor", "venv", "__pycache__", "build", "dist", "target", "out"}


def children(folder, limit, candidates=None, deadline=None):
    rows = []
    with os.scandir(folder) as entries:
        for entry in entries:
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError  # Discard a partial look-ahead.
            if entry.name == ".git":
                continue
            kind = "f"
            if entry.is_dir():
                # Exclude before counting rows in both open and prefetched folders.
                if entry.name == "__pycache__":
                    continue
                marker = os.path.join(entry.path, ".git")
                kind = "g" if os.path.exists(marker) else "d"
                # Show directory links, but never follow them speculatively.
                if (candidates is not None and not entry.name.startswith(".")
                        and entry.name.lower() not in SKIP and not entry.is_symlink()
                        and not (os.name == "nt" and entry.stat(follow_symlinks=False).st_file_attributes
                                 & stat.FILE_ATTRIBUTE_REPARSE_POINT)):
                    candidates.append(entry.name)
            rows.append((entry.name, kind))
            if len(rows) >= limit:
                break
    return rows


def scan(root, paths):
    home = os.path.normcase(os.path.normpath(os.path.expanduser("~")))
    requested = set(paths)
    queue = deque()
    listing, ahead = [], []
    budget = TOTAL
    for relative in paths:
        folder = os.path.join(root, relative) if relative else root
        normalized = os.path.normcase(os.path.normpath(folder))
        prefetch = normalized != home and os.path.dirname(normalized) != normalized
        candidates = [] if prefetch and budget else None
        try:
            rows = children(folder, min(budget, PER_FOLDER) + 1, candidates)
        except (FileNotFoundError, NotADirectoryError):
            if not relative:
                raise
            rows = []
        listing.append((relative, rows))
        budget -= min(budget, PER_FOLDER, len(rows))
        for name in candidates or ():
            child = relative + "/" + name if relative else name
            if child not in requested:
                queue.append((child, 1))

    # A cold read must not turn into a recursive walk of a large workspace.
    deadline = time.monotonic() + 0.04
    spare = 2000
    for _ in range(32):
        if not queue or spare <= 0 or time.monotonic() >= deadline:
            break
        relative, depth = queue.popleft()
        candidates = []
        try:
            rows = children(os.path.join(root, relative), min(PER_FOLDER, spare) + 1,
                            candidates if depth == 1 else None, deadline)
        except OSError:
            continue  # An inaccessible neighbor must not hide the requested folder.
        if len(rows) > spare:
            continue
        ahead.append((relative, rows))
        spare -= len(rows)
        for name in candidates:
            child = relative + "/" + name
            if child not in requested:
                queue.append((child, 2))
    return {"listing": listing, "ahead": ahead}


def valid_request(paths):
    # Only tree-relative names are accepted. The root comes from the launch
    # arguments, never from a request. Backslash is a legal name on Linux.
    if not isinstance(paths, list) or not 0 < len(paths) <= TOTAL + 1:
        return False
    for path in paths:
        if not isinstance(path, str) or "\0" in path:
            return False
        if path and any(part in ("", ".", "..") for part in path.split("/")):
            return False
        if os.name == "nt" and (":" in path or "\\" in path):
            return False
    return True


def answer(root, channel, name):
    request = os.path.join(channel, name)
    if os.path.islink(request):
        return False
    with open(request, "rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    if not raw.endswith(b"\n") and len(raw) <= 1024 * 1024:
        return False  # The writer is still working.
    result = None
    try:
        paths = json.loads(raw) if len(raw) <= 1024 * 1024 else None
        if valid_request(paths):
            result = scan(root, paths)
    except (OSError, ValueError):
        pass  # The caller can retry with the regular directory reader.
    reply = request[:-4] + ".json"
    with open(reply + ".tmp", "xb") as stream:
        stream.write(json.dumps(result, separators=(",", ":")).encode("ascii"))
    os.replace(reply + ".tmp", reply)
    os.unlink(request)
    return True


def serve(root, channel, idle=45, lifetime=540):
    # Herdr's exec has no streaming stdin and a ten-minute ceiling. Share a
    # private directory with this view only. No network listener or daemon.
    if not re.fullmatch(r"scan-[a-z0-9-]+", os.path.basename(channel)) or os.path.islink(channel):
        return
    start = last = time.monotonic()
    try:
        while time.monotonic() - start < lifetime and time.monotonic() - last < idle:
            names = os.listdir(channel)
            if "stop" in names:
                break
            for name in names:
                if re.fullmatch(r"[0-9]+\.req", name) and answer(root, channel, name):
                    last = time.monotonic()
            # A short burst while navigating, then back off while idle.
            time.sleep(0.004 if time.monotonic() - last < 1 else 0.03)
    finally:
        for name in os.listdir(channel):
            if name == "stop" or re.fullmatch(r"[0-9]+\.(req|json(\.tmp)?)", name):
                try:
                    os.unlink(os.path.join(channel, name))
                except OSError:
                    pass
        os.rmdir(channel)


if __name__ == "__main__":
    if sys.argv[1] == "--serve":
        serve(sys.argv[2], sys.argv[3])
    else:
        print(json.dumps(scan(sys.argv[1], json.loads(sys.argv[2])), separators=(",", ":")))
