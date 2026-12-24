"""Short-lived, read-only references to one confirmed prefix of a session.

The public command accepts no session IDs, paths or executable operations. Only
the desktop issues grants. A grant limits this reader, not the agent's own OS
permissions. Nothing from a transcript is cached on disk.
"""
from collections import deque
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import sys
import time

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import json_store
import transcript

TTL = 1800
TOKEN = re.compile(r"[a-f0-9]{48}")
NAME = re.compile(r"[a-f0-9]{64}\.json")
STALE = "Session changed or unavailable. Add the session again or quote messages."
EXPIRED = "Session reference expired or unavailable. Add the session again."
USAGE = "Use info, latest [1-5], search WORDS [START], or read START [END] [OFFSET]."


class RefError(Exception):
    pass


def _hash(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _snapshot(rows, limit, collect):
    stamp, count = hashlib.sha256(), 0
    for count, msg in enumerate(islice(transcript.visible(rows), limit), 1):
        # clean() excludes NUL, so neither role nor message boundaries can shift.
        stamp.update(msg["role"].encode() + b"\0")
        stamp.update(msg["text"].encode())
        stamp.update(b"\0")
        if collect:
            collect(count, msg)
    return {"count": count, "digest": stamp.hexdigest()}


def _inspect(home, ref, collect=None, index=None):
    import sessions
    agent, key = ref["agent"], ref["key"]
    if agent not in sessions.AGENTS or not isinstance(key, str):
        raise RefError(STALE)
    for _, candidate, _, path, sql in sessions.resolve(home, [(agent, key)], index):
        if candidate != key:
            continue
        data = sessions.read(agent, path, sql, full=True, consume=lambda rows:
                             _snapshot(rows, ref.get("count"), collect))
        if (data and data.get("id") == ref["id"] and _hash(sessions.local(data["cwd"]) or "") == ref["folder"]
                and data.get("messages") and data["messages"]["count"]):
            snap = data["messages"]
            if "count" not in ref or (snap["count"] == ref["count"] and snap["digest"] == ref["digest"]):
                return snap
        break
    raise RefError(STALE)


def prepare(home, req, index=None):
    """A preview has an exact command but cannot be used before Send."""
    ref = {k: req[k] for k in ("agent", "key", "id")}
    ref["folder"] = _hash(req["cwd"])
    ref.update(_inspect(home, ref, index=index))
    token = secrets.token_hex(24)
    ref.update(token=token, expires=int(time.time()) + TTL)
    args = [sys.executable, "-I", "-B", "-S", "-X", "utf8", str(Path(__file__).resolve()), token]
    if any(transcript.clean(arg) != arg or "\n" in arg or "\r" in arg for arg in args):
        raise RefError("The reader path is unavailable. Quote messages instead.")
    if os.name == "nt":
        command = "& " + " ".join("'" + arg.replace("'", "''") + "'" for arg in args)
    else:
        command = shlex.join(args)
    return {"grant": ref, "command": command}


def preview(home, req):
    """View the draft's frozen history locally, even before it is shared."""
    ref, position = req["snapshot"], req["start"]
    if type(position) is not int or not 0 <= position < ref["count"]:
        raise RefError(STALE)
    result = {}

    def collect(i, msg):
        if i == position + 1:
            result.update(transcript.chunk(msg, position, req, i < ref["count"]))

    _inspect(home, ref, collect)
    return result


def _directory(home, create=False):
    # Use the same per-user location even if an agent overrides TMPDIR.
    base = home / ("AppData/Local/Temp" if os.name == "nt" else ".cache")
    if create and not base.exists() and json_store._safe_parents(base):
        base.mkdir(mode=0o700, exist_ok=True)
    folder = base / "loopy-session-refs"
    if not json_store._safe_parents(folder):
        raise RefError(EXPIRED)
    if create:
        folder.mkdir(mode=0o700, exist_ok=True)
    if not json_store._directory(folder):
        raise RefError(EXPIRED)
    info = folder.lstat()
    if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise RefError(EXPIRED)
    return folder


def _load(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or json_store._reparse(info) or info.st_nlink != 1 or
            info.st_size > 2048 or (os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077))):
        raise RefError(EXPIRED)
    with path.open("rb") as fp:
        if not os.path.samestat(info, os.fstat(fp.fileno())):
            raise RefError(EXPIRED)
        data = json.loads(fp.read(2049))
    if not isinstance(data, dict) or not time.time() < data["expires"] <= time.time() + TTL:
        raise RefError(EXPIRED)
    return data


def activate(home, grants):
    """Called only on explicit delivery. Retries can't extend a reference."""
    if not isinstance(grants, list) or not 1 <= len(grants) <= 32:
        raise RefError(EXPIRED)
    pending = {}
    for grant in grants:
        ref = {k: grant[k] for k in ("agent", "key", "id", "folder", "count", "digest", "expires")}
        if (not TOKEN.fullmatch(grant["token"]) or type(ref["count"]) is not int or ref["count"] <= 0
                or type(ref["expires"]) is not int or not time.time() < ref["expires"] <= time.time() + TTL):
            raise RefError(EXPIRED)
        _inspect(home, ref)
        pending[_hash(grant["token"]) + ".json"] = ref
    folder = _directory(home, create=True)
    now = time.time()
    for path in folder.iterdir():
        try:
            if NAME.fullmatch(path.name) and path.lstat().st_mtime + TTL < now:
                path.unlink()
        except OSError:
            pass
    for name, ref in pending.items():
        path = folder / name
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            if _load(path) != ref:
                raise RefError(EXPIRED)
        else:
            with os.fdopen(fd, "w", encoding="ascii") as fp:
                json.dump(ref, fp)
    return {"ready": True}


def _number(arg, smallest=1, largest=2**31 - 1):
    if not re.fullmatch(r"[0-9]{1,10}", arg) or not smallest <= int(arg) <= largest:
        raise RefError(USAGE)
    return int(arg)


def _part(number, msg, offset=0, length=2400):
    text = msg["text"]
    item = {"position": number, "role": msg["role"], "text": text[offset:offset + length]}
    if offset:
        item["offset"] = offset
    if offset + length < len(text):
        item["nextOffset"] = offset + length
    return item


def _query(args, count):
    """Bound both result size and intermediate storage independently of log length."""
    result = {"messages": []}
    items = result["messages"]
    if len(args) == 1 and args[0] == "info":
        return {}, None
    if args[0] == "latest" and len(args) <= 2:
        pairs = deque(maxlen=_number(args[1], 1, 5) if len(args) == 2 else 1)
        question = None

        def collect(i, msg):
            nonlocal question
            if msg["role"] == "user":
                question = _part(i, msg, length=1000)
            elif question:
                pairs.append((question, _part(i, msg, length=1000)))
                question = None
                items[:] = [part for pair in pairs for part in pair]
    elif args[0] == "search" and len(args) in (2, 3) and 0 < len(args[1].strip()) <= 256:
        query = args[1].strip().casefold()
        first = _number(args[2]) if len(args) == 3 else 1

        def collect(i, msg):
            if i < first or "next" in result:
                return
            hit, _ = transcript.match_span(msg["text"], query)
            if hit >= 0:
                if len(items) == 10:
                    result["next"] = i
                else:
                    items.append(_part(i, msg, max(0, hit - 160), 640))
    elif args[0] == "read" and 2 <= len(args) <= 4:
        first = _number(args[1], 1, count)
        end = _number(args[2], first, count) if len(args) >= 3 else first
        offset = _number(args[3], 0) if len(args) == 4 else 0
        last = min(end, first + 3)
        if last < end:
            result["next"] = last + 1

        def collect(i, msg):
            if first <= i <= last:
                items.append(_part(i, msg, offset if i == first else 0))
    else:
        raise RefError(USAGE)
    return result, collect


def query(home, token, args):
    if not TOKEN.fullmatch(token) or not args:
        raise RefError(EXPIRED)
    ref = _load(_directory(home) / (_hash(token) + ".json"))
    result, collect = _query(args, ref["count"])
    # Buffer the limited answer until the entire authorized prefix matches.
    _inspect(home, ref, collect)
    if time.time() >= ref["expires"]:
        raise RefError(EXPIRED)
    return {"agent": ref["agent"], "count": ref["count"], "expires": ref["expires"], **result}


if __name__ == "__main__":
    try:
        reply = query(Path.home(), sys.argv[1], sys.argv[2:])
    except (RefError, OSError, ValueError, TypeError, KeyError, IndexError, OverflowError) as error:
        print(json.dumps({"error": str(error) if isinstance(error, RefError) else EXPIRED}))
        sys.exit(1)
    print(json.dumps(reply, ensure_ascii=False, separators=(",", ":")))
