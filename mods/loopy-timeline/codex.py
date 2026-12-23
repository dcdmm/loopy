"""Read local Codex prompts, a folded transcript, or one turn's visible activity."""
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path


def database(home, name):
    # Never create a database or replay the (potentially huge) rollout log.
    uri = (home / name).as_uri() + "?mode=ro"
    return closing(sqlite3.connect(uri, uri=True, timeout=0.25))


def question(raw):
    content = json.loads(raw).get("content", [])
    text = "\n".join(p["text"] for p in content if p.get("type") == "text").strip()
    if text.startswith("<send_user_message_question_reply>"):
        return ""
    return text or ("[Image]" if any(p.get("type") in ("image", "localImage") for p in content) else "")


def project_path(cwd):
    path = os.path.normcase(os.path.normpath(cwd))
    # Codex can store a Windows extended path while Herdr reports the
    # ordinary drive or UNC path. Keep the full project path in both cases.
    if os.name == "nt" and path.startswith("\\\\?\\"):
        if path.startswith("\\\\?\\unc\\"):
            return "\\\\" + path[8:]
        if path[5:7] == ":\\":
            return path[4:]
    return path


# Only user-facing items can make a turn expandable. Don't display reasoning,
# context, MCP arguments or the raw rollout.
TOOLS = {
    "commandExecution": "Ran command", "fileChange": "Edited files",
    "webSearch": "Searched", "imageView": "Viewed image", "imageGeneration": "Generated image",
    "mcpToolCall": "Called tool", "collabAgentToolCall": "Agent activity",
    "dynamicToolCall": "Called tool", "plan": "Updated plan",
}
VISIBLE = "i.item_type IN (" + ",".join("?" for _ in TOOLS) + """)
    OR (i.item_type='agentMessage' AND i.item_id IS NOT t.final_agent_item_id
        AND has_commentary(i.item_json))"""


def has_commentary(raw):
    # Some resumed turns retain earlier final answers or empty agent messages.
    # They must not produce an arrow with nothing behind it.
    try:
        data = json.loads(raw)
        return data.get("phase") in (None, "commentary") and bool((data.get("text") or "").strip())
    except (ValueError, TypeError, AttributeError):
        return False


def timing(status, duration, completed):
    if status == "interrupted":
        return "Interrupted"
    if status == "failed":
        return "Failed"
    if status != "completed" or not isinstance(duration, int) or duration < 0:
        return None
    minutes, seconds = divmod(duration // 1000, 60)
    hours, minutes = divmod(minutes, 60)
    elapsed = (f"{hours}h " if hours else "") + (f"{minutes}m " if hours or minutes else "") + f"{seconds}s"
    label = "Worked for " + ("<1s" if duration < 1000 else elapsed)
    if isinstance(completed, int) and 0 < completed < 32503680000:
        end = datetime.fromtimestamp(completed)
        month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()[end.month - 1]
        day = "" if end.date() == datetime.now().date() else f"{month} {end.day} at "
        label += f" • {day}{end:%H:%M}"
    return label


def activity(kind, data):
    if kind == "agentMessage":
        return data["text"].strip()
    if kind == "commandExecution":
        command = data.get("command") or ""
        shell = re.fullmatch(r"(?:\S*/)?(?:ba|z|da)?sh -l?c '(.*)'", command, re.S)
        if shell:
            command = shell[1].replace("'\\''", "'")
        return ("Ran " + command) if command else TOOLS[kind]
    if kind == "fileChange":
        files = [c.get("path", "").replace("\\", "/").split("/")[-1] for c in data.get("changes", [])]
        if files:
            return "Edited " + files[0] + (f" and {len(files) - 1} more" if len(files) > 1 else "")
    if kind == "webSearch" and data.get("query"):
        return "Searched " + data["query"]
    if kind == "imageView" and data.get("path"):
        return "Viewed " + data["path"].replace("\\", "/").split("/")[-1]
    if data.get("tool"):
        return "Called " + ".".join(filter(None, [data.get("server"), data["tool"]]))
    return TOOLS[kind]


def file_patch(data):
    return "\n".join(c.get("path", "") + "\n" + c.get("diff", "") for c in data.get("changes", []))


def work(db, thread, ordinal, detail, patches=False):
    # Resolve the clicked prompt inside this thread again. A step must also
    # belong to this exact turn, including after steering or a rollback.
    rows = db.execute(f"""SELECT i.rollout_ordinal, i.item_type, i.item_json, t.final_agent_item_id IS NOT NULL
        FROM thread_items q JOIN thread_turns t USING(thread_id, turn_id)
        JOIN thread_items i ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id
        WHERE q.thread_id=? AND q.rollout_ordinal=? AND q.item_type='userMessage'
          AND ({VISIBLE}) AND (? IS NULL OR i.rollout_ordinal=?)
        ORDER BY i.rollout_ordinal""", (thread, ordinal, *TOOLS, detail, detail))
    steps = []
    # The query already reads each item. Carry small completed edits back on
    # this trip only, without fetching command output or a second turn.
    remaining = 16384 if patches else 0
    for pos, kind, raw, finished in rows:
        data = json.loads(raw)
        title = activity(kind, data)
        if not title:
            continue
        if detail is not None:
            if kind == "commandExecution":
                body = data.get("aggregatedOutput") or ""
                if data.get("exitCode") is not None:
                    body = body.rstrip() + f"\nExit code {data['exitCode']}"
            elif kind == "fileChange":
                body = file_patch(data)
            else:
                return None
            return body[:16384] + ("\n…" if len(body) > 16384 else "")
        if kind == "agentMessage":
            steps.append({"text": title})
        else:
            label = " ".join(title.split())
            step = {"text": label[:240] + ("…" if len(label) > 240 else ""), "tool": True}
            if (kind == "commandExecution" and (data.get("aggregatedOutput") or data.get("exitCode") is not None)
                    or kind == "fileChange" and data.get("changes")):
                step["detail"] = pos
                if kind == "fileChange" and finished and len(raw) <= remaining:
                    try:
                        step["patch"] = file_patch(data)
                        remaining -= len(raw)
                    except TypeError:
                        pass  # An invalid optional diff must not hide other steps.
            steps.append(step)
    return steps if detail is None else None


CACHE_ITEMS = 512
CACHE_CHARS = 768 * 1024


def native_events(db, thread, prompts):
    # Stop at the first record beyond a native page. Don't count or read
    # potentially enormous tool outputs across the whole thread.
    count, users, turns = db.execute("""SELECT COUNT(*), SUM(item_type='userMessage'),
        COUNT(DISTINCT turn_id) FROM (SELECT item_type, turn_id FROM thread_items
        WHERE thread_id=? LIMIT 101)""", (thread,)).fetchone()
    if count > 100 or users != prompts or turns != prompts:
        return 0
    # A turn without a user item is also an uncertain restore.
    total = db.execute("""SELECT COUNT(*) FROM (SELECT 1 FROM thread_turns
        WHERE thread_id=? LIMIT 51)""", (thread,)).fetchone()[0]
    return count if total == prompts else 0


def read(home, thread, cwd, transcript=False, *, inline=False, ordinal=None, detail=None,
         window=None, span=None, snapshot=False, patches=False):
    if not re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", thread) or not cwd:
        return None
    if (snapshot and window is None) or (window is not None and window < 1):
        return None
    if span is not None and not 0 <= span[0] <= span[1]:
        return None
    with database(home, "state_5.sqlite") as db:
        entry = db.execute("SELECT cwd FROM threads WHERE id=? AND archived=0", (thread,)).fetchone()
        if not entry or project_path(entry[0]) != project_path(cwd):
            return None
    with database(home, "thread_history_1.sqlite") as db:
        db.create_function("has_commentary", 1, has_commentary)
        if ordinal is not None:
            return work(db, thread, ordinal, detail, patches)
        if window is not None or span is not None:
            # The rail, page and steering check must see one SQLite snapshot.
            db.execute("BEGIN")
            transcript = True
        if window is not None or (not transcript and not inline):
            # Codex indexes userMessage separately from tools and model output.
            rows = db.execute("""SELECT rollout_ordinal, item_json FROM thread_items
                WHERE thread_id=? AND item_type='userMessage' ORDER BY rollout_ordinal""", (thread,))
            prompts = [{"ordinal": pos, "text": text[:384]} for pos, raw in rows if (text := question(raw))]
            if window is None:
                return prompts
            if not prompts:
                empty = {"prompts": [], "items": []}
                if snapshot:
                    empty.update(cache=[], native=False)
                return empty
            count = window + (CACHE_ITEMS if snapshot else 0)
            span = (prompts[max(0, len(prompts) - count)]["ordinal"], prompts[-1]["ordinal"])
        # Read backwards so steering belongs to the last visible prompt in
        # each turn, even when a range ends just before the follow-up.
        following = object()
        if span and window is None:
            rows = db.execute("""SELECT turn_id, item_json FROM thread_items
                WHERE thread_id=? AND item_type='userMessage' AND rollout_ordinal>?
                ORDER BY rollout_ordinal""", (thread, span[1]))
            for turn, raw in rows:
                if question(raw):
                    following = turn
                    break
        # Older stores may lack timings. Keep their answers readable.
        columns = {c[1] for c in db.execute("PRAGMA table_info(thread_turns)")}
        timing_fields = ", ".join("t." + name if name in columns else "NULL"
                                  for name in ("status", "duration_ms", "completed_at"))
        # Inline terminals have inert scrollback. Mark only prompts that need
        # the interactive reader, without fetching replies on a rail refresh.
        reply_field = "a.item_json" if transcript else "NULL"
        bounds = "AND q.rollout_ordinal BETWEEN ? AND ?" if span else ""
        rows = db.execute(f"""SELECT q.rollout_ordinal, q.turn_id, q.item_json, {reply_field},
              {timing_fields}, EXISTS(SELECT 1 FROM thread_items i
                WHERE i.thread_id=t.thread_id AND i.turn_id=t.turn_id AND ({VISIBLE}))
            FROM thread_items q LEFT JOIN thread_turns t
              ON t.thread_id=q.thread_id AND t.turn_id=q.turn_id
            LEFT JOIN thread_items a ON a.thread_id=t.thread_id AND a.turn_id=t.turn_id
              AND a.item_id=t.final_agent_item_id AND a.item_type='agentMessage'
            WHERE q.thread_id=? AND q.item_type='userMessage' {bounds}
            ORDER BY q.rollout_ordinal DESC""", (*TOOLS, thread, *(span or ())))
        items = []
        remaining = CACHE_CHARS
        # Every eligible turn has at least one user item and one reply.
        native = snapshot and len(prompts) <= 50
        seen = set()
        for pos, turn, raw, reply, status, duration, completed, expandable in rows:
            text = question(raw)
            if not text:
                continue
            cached = snapshot and len(items) >= window
            item = {"ordinal": pos, "text": text, "answer": ""}
            if turn != following:
                try:
                    final = json.loads(reply) if reply else {}
                    answer = final.get("text", "")
                except (ValueError, TypeError, AttributeError):
                    if cached:
                        break  # A bad older reply must not hide the first page.
                    raise
                if isinstance(answer, str):
                    item["answer"] = answer
                label = timing(status, duration, completed)
                if label:
                    item["work"] = {"label": label, "expandable": bool(expandable)}
                if native:
                    native = bool(turn is not None and turn not in seen and status == "completed"
                                  and isinstance(completed, int) and completed > 0 and label
                                  and item["answer"].strip() and final.get("phase") in (None, "final_answer"))
                    seen.add(turn)
            else:
                native = False
            if cached:
                remaining -= len(text) + len(item["answer"])
                if remaining < 0:
                    break
            items.append(item)
            following = turn
        items.reverse()
        if snapshot:
            events = native_events(db, thread, len(prompts)) if native and len(items) == len(prompts) else 0
            page = {"prompts": prompts, "items": items[-window:], "cache": items[:-window], "native": bool(events)}
            if events:
                page["eventCount"] = events
            return page
        if window is not None:
            return {"prompts": prompts, "items": items}
        if not transcript:
            return [{"ordinal": p["ordinal"], "text": p["text"][:384],
                     "foldable": p.get("work", {}).get("expandable", False)} for p in items]
        return items


def resume_pid(shell, thread, cwd, proc=Path("/proc")):
    """Check just this terminal's foreground group during the first WSL snapshot."""
    if sys.platform != "linux" or shell <= 1:
        return None

    def tty(pid):
        # comm can contain spaces and parentheses. Fields 6–8 are the
        # session, controlling tty and foreground process group.
        fields = (proc / str(pid) / "stat").read_bytes().rsplit(b")", 1)[1].split()
        return tuple(map(int, fields[3:6]))

    try:
        session, device, pid = tty(shell)
        if session != shell or not device or pid <= 1 or tty(pid) != (session, device, pid):
            return None
        child = proc / str(pid)
        if child.stat().st_uid != os.getuid() or (child / "exe").readlink().name != "codex":
            return None
        if (child / "cwd").readlink() != Path(cwd):
            return None
        # Do not infer the thread from a shell wrapper or a free-form
        # prompt. Only accept a plain, explicit, full-screen resume.
        args = (child / "cmdline").read_bytes().split(b"\0")[1:]
        resume = [b"resume", thread.encode(), b""]
        if args in (resume, [b"--no-daemon", *resume]) and tty(shell) == (session, device, pid):
            return pid
    except (OSError, ValueError, IndexError):
        pass  # A process exit or restricted procfs leaves normal detection in charge.
    return None


def request(home, thread, cwd, mode="", *args):
    if not args and mode in ("", "transcript", "inline"):
        return read(home, thread, cwd, mode == "transcript", inline=mode == "inline")
    if not all(re.fullmatch("[0-9]{1,16}", s) and int(s) < 2**53 for s in args):
        return None
    ids = tuple(map(int, args))
    if mode == "resume" and len(ids) == 2:
        page = read(home, thread, cwd, window=ids[0], snapshot=True)
        if page and page["items"] and not page["native"]:
            pid = resume_pid(ids[1], thread, cwd)
            if pid:
                page["foregroundPid"] = pid
        return page
    if mode in ("window", "snapshot") and len(ids) == 1:
        return read(home, thread, cwd, window=ids[0], snapshot=mode == "snapshot")
    if mode == "range" and len(ids) == 2:
        return read(home, thread, cwd, span=ids)
    if mode == "work" and len(ids) in (1, 2):
        return read(home, thread, cwd, ordinal=ids[0], detail=ids[1] if len(ids) == 2 else None)
    if mode == "work-page" and len(ids) == 1:
        return read(home, thread, cwd, ordinal=ids[0], patches=True)
    return None


def encode(result, limit=8 * 1024 * 1024):
    def dump(value):
        return json.dumps(value, ensure_ascii=False).encode("utf-8", "replace")

    payload = dump(result)
    # Never let optional prefetch push a usable window past Herdr's exec limit.
    if len(payload) > limit and isinstance(result, dict) and result.get("cache"):
        return dump({"prompts": result["prompts"], "items": result["items"], "cache": [], "native": False})
    if len(payload) > limit and isinstance(result, list) and any("patch" in item for item in result):
        return dump([{k: v for k, v in item.items() if k != "patch"} for item in result])
    return payload


if __name__ == "__main__":
    try:
        base = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        result = request(base, *sys.argv[1:])
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, OverflowError, AttributeError):
        result = None
    sys.stdout.buffer.write(encode(result))
