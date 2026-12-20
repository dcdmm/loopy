"""List open folders in one process, plus a bounded look-ahead for the next click."""

import json
import os
import re
import stat
import sys
import time
from collections import deque
from fnmatch import translate


# Keep these in sync with the tree's display limits. One extra name signals truncation.
PER_FOLDER, TOTAL = 500, 5000
SKIP = {"node_modules", "vendor", "venv", "__pycache__", "build", "dist", "target", "out"}


class Excludes:
    """Compile once per reader. Only * and ? are special inside a path segment."""

    def __init__(self, patterns, fold=False):
        self.fold = fold
        self.names = set()
        self.paths = set()
        for pattern in patterns:
            parts = (pattern.lower() if fold else pattern).split("/")
            while parts and parts[-1] == "**":
                parts.pop()
            if not parts:
                parts = ["*"]
            if len(parts) == 2 and parts[0] == "**" and not set("*?").intersection(parts[1]):
                self.names.add(parts[1])
                continue
            rule = []
            for part in parts:
                if part == "**":
                    if not rule or rule[-1] != "**":
                        rule.append("**")
                else:
                    rule.append(re.compile(translate(part.replace("[", "[[]"))).match)
            self.paths.add(tuple(rule))

    def for_folder(self, relative):
        # Resolve parent segments once. A ** can consume this directory
        # or let the next segment match it. Merge equivalent suffixes.
        rules = self.paths
        for name in relative.split("/") if relative else ():
            if self.fold:
                name = name.lower()
            if name in self.names:
                return None  # An excluded ancestor may still be expanded.
            following = set()
            for rule in rules:
                if rule[0] == "**":
                    following.add(rule)
                    rule = rule[1:]
                if rule[0](name):
                    if len(rule) == 1:
                        return None
                    following.add(rule[1:])
            rules = following

        tests = [r[-1] for r in rules if len(r) == 1 or (len(r) == 2 and r[0] == "**")]
        if not tests:
            return (lambda name: name.lower() in self.names) if self.fold else self.names.__contains__

        def hidden(name):
            if self.fold:
                name = name.lower()
            return name in self.names or any(test(name) for test in tests)
        return hidden


def children(folder, limit, candidates=None, deadline=None, excludes=None, relative=""):
    rows = []
    hidden = excludes.for_folder(relative) if excludes else None
    if excludes and hidden is None:
        return rows
    with os.scandir(folder) as entries:
        for entry in entries:
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError  # Discard a partial look-ahead.
            if entry.name == ".git" or (hidden and hidden(entry.name)):
                continue
            kind = "f"
            if entry.is_dir():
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


def scan(root, paths, excludes=None):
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
            rows = children(folder, min(budget, PER_FOLDER) + 1, candidates,
                            excludes=excludes, relative=relative)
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
                            candidates if depth == 1 else None, deadline, excludes, relative)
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


def answer(root, channel, name, excludes=None):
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
            result = scan(root, paths, excludes)
    except (OSError, ValueError):
        pass  # The caller can retry with the regular directory reader.
    reply = request[:-4] + ".json"
    with open(reply + ".tmp", "xb") as stream:
        stream.write(json.dumps(result, separators=(",", ":")).encode("ascii"))
    os.replace(reply + ".tmp", reply)
    os.unlink(request)
    return True


def serve(root, channel, idle=45, lifetime=540, excludes=None):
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
                if re.fullmatch(r"[0-9]+\.req", name) and answer(root, channel, name, excludes):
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
    args = sys.argv[1:]
    excludes = None
    if args[0] == "--exclude":
        excludes = Excludes(**json.loads(args[1]))
        args = args[2:]
    if args[0] == "--serve":
        serve(args[1], args[2], excludes=excludes)
    else:
        print(json.dumps(scan(args[0], json.loads(args[1]), excludes), separators=(",", ":")))
