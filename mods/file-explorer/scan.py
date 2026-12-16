"""List open folders in one process, plus a bounded look-ahead for the next click."""

import json
import os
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


if __name__ == "__main__":
    print(json.dumps(scan(sys.argv[1], json.loads(sys.argv[2])), separators=(",", ":")))
