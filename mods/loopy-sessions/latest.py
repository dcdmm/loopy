"""Short, read-only conversation snippets for visible history rows."""

from time import monotonic


MAX_ROWS = 24
_LIST_BUDGET = 0.080


def _summary(row, entry, read, local, clean):
    modified, key, agent, path, sql = entry
    if row["updated"] != modified // 1000000 or row["key"] != key or row["agent"] != agent:
        return None
    # An earlier candidate may have changed while the rest of a page
    # was scanned. Codex index timestamps come from SQLite, not the file.
    if not sql and path.lstat().st_mtime_ns != modified:
        return None
    item = read(agent, path, sql, full=True, latest=True)
    if not item or item["id"] != row["id"] or local(item["cwd"]) != row["cwd"] or not item.get("messages"):
        return None
    msg = item["messages"][-1]
    text = " ".join(clean(msg["text"][:4096]).split())[:180]
    if text and msg["role"] in ("user", "assistant"):
        return {"role": msg["role"], "text": text}
    return None


def summaries(pairs, read, local, clean, *, inline=False):
    result = {}
    deadline = monotonic() + _LIST_BUDGET if inline else None
    for row, entry in pairs:
        try:
            summary = _summary(row, entry, read, local, clean)
            if inline or summary:
                result[row["key"]] = summary
        except (OSError, ValueError, TypeError, LookupError, AttributeError, RuntimeError, OverflowError):
            # A broken conversation must not cost the other rows their snippets.
            pass
        # Leave unvisited keys absent so the viewport can request them later.
        if inline and monotonic() >= deadline:
            break
    return result


def batch(req, home, inventory, read, local, clean):
    rows = req.get("rows")
    if not isinstance(rows, list) or len(rows) > MAX_ROWS:
        return {"latest": {}}
    wanted = {(r["agent"], r["key"]): r for r in rows
              if isinstance(r, dict) and r.get("agent") in ("codex", "claude", "pi", "agy")
              and all(isinstance(r.get(k), str) for k in ("key", "id", "cwd"))
              and type(r.get("updated")) is int}
    # Resolve the current file/database from the store. The UI supplies only
    # the list identity, never a path to open or a transcript to cache.
    pairs = []
    for entry in inventory(home, {agent for agent, _ in wanted}):
        _, key, agent, _, _ = entry
        row = wanted.pop((agent, key), None)
        if row:
            pairs.append((row, entry))
        if not wanted:
            break
    return {"latest": summaries(pairs, read, local, clean)}
