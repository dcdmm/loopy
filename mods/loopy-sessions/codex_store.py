"""Read Codex's local thread index and projected, user-visible history."""
from contextlib import closing, contextmanager
from heapq import merge
from itertools import chain, islice
import json
import os
from pathlib import Path
import sqlite3
import stat

from json_store import UUID, _safe_parents, _text, clean_prompt


_INVALID = (OSError, ValueError, RuntimeError, sqlite3.Error)
_STATE = "state_5.sqlite"
_HISTORY = "thread_history_1.sqlite"
_LIMIT = 4096


def _regular(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise ValueError("Unexpected Codex database path")
    return True


@contextmanager
def _database(path):
    if not _safe_parents(path) or not _regular(path):
        raise ValueError("No local Codex database")
    # With an existing WAL and its index, a live read-only snapshot includes
    # the last committed turn. Never create missing sidecars on an idle store.
    wal = _regular(path.with_name(path.name + "-wal"))
    shm = _regular(path.with_name(path.name + "-shm"))
    uri = path.as_uri() + ("?mode=ro" if wal and shm else "?mode=ro&immutable=1")
    with closing(sqlite3.connect(uri, uri=True, timeout=0.05)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA temp_store=MEMORY")
        if hasattr(db, "setlimit"):
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 16 * 1024 * 1024)
        db.set_progress_handler(lambda: 1, 4_000_000)
        db.execute("BEGIN")
        yield db


def _columns(db, table):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'", (table,)).fetchone():
        return set()
    return {c[1] for c in db.execute("PRAGMA table_info(" + table + ")")}


def records(home: Path, *, ids=None):
    """Metadata only. Avoid opening the large transcript store for a list."""
    try:
        store = Path(os.environ.get("CODEX_HOME") or home / ".codex").expanduser()
        with _database(store / _STATE) as db:
            columns = _columns(db, "threads")
            if not {"id", "cwd", "first_user_message"} <= columns:
                return
            filters = ["length(id)=36", "length(cwd) BETWEEN 1 AND 4096", "first_user_message <> ''"]
            if ids is not None:
                if not ids:
                    return
                filters.append("id IN (" + ",".join("?" for _ in ids) + ")")
            if "archived" in columns:
                filters.append("archived=0")
            for col in ("source", "thread_source"):
                if col in columns:
                    filters.append(f"coalesce({col}, '') NOT LIKE '%subagent%'")
                    filters.append(f"coalesce({col}, '') NOT LIKE '%guardian_review%'")
            name = "substr(name,1,240)" if "name" in columns else "NULL"
            dates = [f"nullif({col},0)" + ("" if col.endswith("_ms") else "*1000")
                     for col in ("updated_at_ms", "updated_at", "created_at_ms", "created_at")
                     if col in columns]
            if not dates:
                return
            query = f"""SELECT id, cwd, {name}, substr(first_user_message,1,4096),
                        coalesce({','.join(dates)},0) FROM threads WHERE {' AND '.join(filters)}"""
            for sid, cwd, name, first, updated in db.execute(query, ids or ()):
                if (not isinstance(sid, str) or not UUID.fullmatch(sid) or not isinstance(cwd, str)
                        or not isinstance(first, str) or not first.strip() or type(updated) is not int
                        or not 0 < updated < 32503680000000):
                    continue
                # A conversation may start with an internal question reply
                # and have genuine turns later. Use its public name only.
                title = clean_prompt(name) if isinstance(name, str) else ""
                first = clean_prompt(first)
                if not first and not title:
                    continue
                yield {"id": sid, "cwd": cwd, "title": " ".join((title or first).split())[:240],
                       "updated": updated, "_first": first, "_db": store / _HISTORY}
    except _INVALID:
        return


def _turns(db, sid, latest, delegation, whole):
    # The separate user-message index and the turn's final answer pointer
    # avoid reading tool payloads, hidden context and intermediate commentary.
    if not _columns(db, "thread_items"):
        return
    columns = _columns(db, "thread_turns")
    # Keep the position of a skipped prompt without loading its attachment.
    body = "CASE WHEN length(item_json)<=2097152 THEN item_json END" if delegation else "item_json"
    direction = "ASC" if whole else "DESC"
    limit = -1 if whole else _LIMIT
    users = () if latest == "reply" else db.execute(f"""SELECT rollout_ordinal, 'user', {body} FROM thread_items
        WHERE thread_id=? AND item_type='userMessage' AND (? OR length(item_json)<=2097152)
        ORDER BY rollout_ordinal {direction} LIMIT ?""", (sid, delegation, limit))
    replies = ()
    if "final_agent_item_id" in columns:
        order = "t" if "rollout_ordinal" in columns else "i"
        replies = db.execute(f"""SELECT i.rollout_ordinal, 'assistant', i.item_json
            FROM thread_turns t CROSS JOIN thread_items i
            ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id AND i.item_id=t.final_agent_item_id
            WHERE t.thread_id=? AND i.item_type='agentMessage' AND length(i.item_json)<=2097152
            ORDER BY {order}.rollout_ordinal {direction} LIMIT ?""", (sid, limit))
    left = 16 * 1024 * 1024
    for _, role, raw in merge(users, replies, key=lambda row: row[0], reverse=not whole):
        if delegation and role == "user" and raw is None:
            yield {"role": "user", "text": ""}
            continue
        if not isinstance(raw, (str, bytes)):
            continue
        left -= len(raw)
        if not whole and left < 0:
            break
        try:
            item = json.loads(raw)
        except (ValueError, RecursionError):
            continue
        if not isinstance(item, dict):
            continue
        if role == "user":
            text = clean_prompt(_text(item.get("content")))
        elif item.get("phase") in (None, "final_answer") and isinstance(item.get("text"), str):
            text = item["text"].strip()
        else:
            continue
        if text:
            yield {"role": role, "text": text}


def read(item: dict, full: bool = False, *, latest=False, delegation=False, consume=None):
    result = {field: item[field] for field in ("id", "title", "cwd", "updated")}
    if not full and not latest:
        return dict(result, messages=[{"role": "user", "text": item["_first"]}] if item["_first"] else [])
    try:
        with _database(item["_db"]) as db:
            with closing(_turns(db, item["id"], latest, delegation, bool(consume))) as turns:
                if consume:
                    first = next(turns, None)
                    # An empty SQL projection may still have a legacy rollout.
                    return dict(result, messages=consume(chain([first], turns)) if first else [])
                messages = list(islice(turns, 1 if latest else _LIMIT))
                return dict(result, messages=messages[::-1])
    except _INVALID:
        return None
