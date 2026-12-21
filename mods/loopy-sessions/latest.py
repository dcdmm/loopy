"""Short, read-only conversation snippets for visible history rows."""


def batch(req, home, inventory, read, local, clean):
    rows = req.get("rows")
    if not isinstance(rows, list) or len(rows) > 24:
        return {"latest": {}}
    wanted = {(r["agent"], r["key"]): r for r in rows
              if isinstance(r, dict) and r.get("agent") in ("codex", "claude", "pi", "agy")
              and all(isinstance(r.get(k), str) for k in ("key", "id", "cwd"))
              and type(r.get("updated")) is int}
    result = {}
    # Resolve the current file/database from the store. The UI supplies only
    # the list identity, never a path to open or a transcript to cache.
    for modified, key, agent, path, sql in inventory(home, {agent for agent, _ in wanted}):
        row = wanted.pop((agent, key), None)
        if row and row["updated"] == modified // 1000000:
            item = read(agent, path, sql, full=True, latest=True)
            if item and item["id"] == row["id"] and local(item["cwd"]) == row["cwd"] and item.get("messages"):
                msg = item["messages"][-1]
                text = " ".join(clean(msg["text"][:4096]).split())[:180]
                if text and msg["role"] in ("user", "assistant"):
                    result[key] = {"role": msg["role"], "text": text}
        if not wanted:
            break
    return {"latest": result}
