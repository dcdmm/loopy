"""Read local Antigravity CLI conversation databases without starting agy."""

import re
import sqlite3
import stat
from contextlib import closing
from pathlib import Path
from urllib.parse import unquote, urlsplit


_DATABASE = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.db", re.I)
_MAX_STEP = 2 * 1024 * 1024


def _regular(path, kind):
    info = path.lstat()
    # Reject symlinks and Windows directory junctions.
    return kind(info.st_mode) and not (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def candidates(home: Path):
    """The separate Antigravity desktop store needs an explicit CLI import."""
    root = home / ".gemini" / "antigravity-cli" / "conversations"
    try:
        if not all(_regular(p, stat.S_ISDIR) for p in (root.parent.parent, root.parent, root)):
            return
        for path in root.iterdir():
            if _DATABASE.fullmatch(path.name):
                try:
                    if _regular(path, stat.S_ISREG):
                        yield path
                except OSError:
                    continue
    except OSError:
        return


def _varint(data, pos):
    value = 0
    for shift in range(0, 64, 7):
        if pos >= len(data):
            break
        byte = data[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, pos
    raise ValueError("Invalid protobuf integer")


def _field(data, number):
    """Select one length-delimited protobuf field, skipping unrelated bytes."""
    pos = 0
    while pos < len(data):
        tag, pos = _varint(data, pos)
        field, wire = divmod(tag, 8)
        if not field:
            raise ValueError("Invalid field")
        if wire == 0:
            _, pos = _varint(data, pos)
        elif wire in (1, 5):
            pos += 8 if wire == 1 else 4
        elif wire == 2:
            size, pos = _varint(data, pos)
            if size > len(data) - pos:
                raise ValueError("Truncated field")
            if field == number:
                return data[pos:pos + size]
            pos += size
        else:
            raise ValueError("Unknown wire format")
    return b""


def _workspace(blob):
    # Prefer the current folder (7). Workspace 1.1 is also a directory,
    # whereas 1.2 can point at its parent repository.
    raw = _field(blob, 7) or _field(_field(blob, 1), 1)
    uri = urlsplit(raw.decode("utf-8"))
    if uri.scheme != "file" or uri.netloc not in ("", "localhost") or uri.query or uri.fragment:
        return None
    path = unquote(uri.path, errors="strict")
    if not path.startswith("/") or path.startswith("//") or any(ord(c) < 32 for c in path):
        return None
    if re.match(r"^/[a-zA-Z]:/", path):
        return path[1:].replace("/", "\\")
    return path


def _turns(db, full, latest=False, *, delegation=False, whole=False):
    # Only explicit user input (19.2) and visible planner text (20.1).
    # Never pull tool results, thoughts, signatures or context into search.
    # A NULL payload marks the position of an oversized user step.
    query = """SELECT step_type, CASE WHEN length(step_payload) <= ?1 THEN step_payload END FROM steps
               WHERE step_type IN (14, ?2) AND typeof(step_payload) = 'blob'
               AND (length(step_payload) <= ?1 OR (?3 AND step_type=14)) ORDER BY idx"""
    if not whole:
        query += " DESC LIMIT 4096" if full else " LIMIT 8"
    left = 16 * 1024 * 1024
    for kind, payload in db.execute(query, (_MAX_STEP, 15 if full else 14, delegation)):
        if payload is None:
            yield {"role": "user", "text": ""}
            continue
        left -= len(payload)
        if not whole and left < 0:
            break
        user = kind == 14
        if latest == "reply" and user:
            continue
        try:
            body = _field(payload, 19 if user else 20)
            text = _field(body, 2 if user else 1).decode("utf-8").strip()
        except ValueError:
            text = ""
        if text or (delegation and user):
            yield {"role": "user" if user else "assistant", "text": text}
            if not full or latest:
                break


def read(path: Path, *, full: bool = False, latest=False, delegation=False, consume=None):
    """Use checkpointed data only. SQLite must never create a WAL or SHM file."""
    try:
        if not _DATABASE.fullmatch(path.name) or not _regular(path, stat.S_ISREG):
            return None
        uri = path.as_uri() + "?mode=ro&immutable=1"
        with closing(sqlite3.connect(uri, uri=True, timeout=0)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            if hasattr(db, "setlimit"):
                db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 4 * _MAX_STEP)
            # Also bound work on malformed stores with no matching rows.
            db.set_progress_handler(lambda: 1, 2_000_000)
            tables = db.execute("""SELECT count(*) FROM sqlite_master WHERE type='table'
                                   AND name IN ('trajectory_meta', 'trajectory_metadata_blob', 'steps')""")
            if tables.fetchone()[0] != 3:
                return None
            identity = db.execute("SELECT cascade_id FROM trajectory_meta LIMIT 1").fetchone()
            if not identity or identity[0] != path.stem:
                return None
            meta = db.execute("""SELECT data FROM trajectory_metadata_blob
                                 WHERE id='main' AND typeof(data)='blob' AND length(data) <= ?""",
                              (_MAX_STEP,)).fetchone()
            cwd = _workspace(meta[0]) if meta else None
            if not cwd:
                return None
            first = list(_turns(db, False))
            if not first:
                return None
            title = " ".join(first[0]["text"][:1024].split())[:160]
            messages = first
            if full or latest:
                turns = _turns(db, True, latest, delegation=delegation, whole=bool(consume))
                messages = consume(turns) if consume else list(turns)[::-1]
            return {"id": path.stem, "cwd": cwd, "title": title, "messages": messages}
    except (OSError, ValueError, sqlite3.Error):
        return None
