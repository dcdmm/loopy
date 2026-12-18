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


def work(db, thread, ordinal, detail):
    # Resolve the clicked prompt inside this thread again. A step must also
    # belong to this exact turn, including after steering or a rollback.
    rows = db.execute(f"""SELECT i.rollout_ordinal, i.item_type, i.item_json
        FROM thread_items q JOIN thread_turns t USING(thread_id, turn_id)
        JOIN thread_items i ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id
        WHERE q.thread_id=? AND q.rollout_ordinal=? AND q.item_type='userMessage'
          AND ({VISIBLE}) AND (? IS NULL OR i.rollout_ordinal=?)
        ORDER BY i.rollout_ordinal""", (thread, ordinal, *TOOLS, detail, detail))
    steps = []
    for pos, kind, raw in rows:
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
                body = "\n".join(c.get("path", "") + "\n" + c.get("diff", "") for c in data.get("changes", []))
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
            steps.append(step)
    return steps if detail is None else None


def read(home, thread, cwd, transcript=False, *, inline=False, ordinal=None, detail=None):
    if not re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", thread) or not cwd:
        return None
    with database(home, "state_5.sqlite") as db:
        entry = db.execute("SELECT cwd FROM threads WHERE id=? AND archived=0", (thread,)).fetchone()
        if not entry or project_path(entry[0]) != project_path(cwd):
            return None
    with database(home, "thread_history_1.sqlite") as db:
        db.create_function("has_commentary", 1, has_commentary)
        if ordinal is not None:
            return work(db, thread, ordinal, detail)
        if not transcript and not inline:
            # Codex indexes userMessage separately from tools and model output.
            rows = db.execute("""SELECT rollout_ordinal, item_json FROM thread_items
                WHERE thread_id=? AND item_type='userMessage' ORDER BY rollout_ordinal""", (thread,))
            prompts = [{"ordinal": pos, "text": text[:384]} for pos, raw in rows if (text := question(raw))]
            return prompts
        # Older stores may lack timings. Keep their answers readable.
        columns = {c[1] for c in db.execute("PRAGMA table_info(thread_turns)")}
        timing_fields = ", ".join("t." + name if name in columns else "NULL"
                                  for name in ("status", "duration_ms", "completed_at"))
        # Inline terminals have inert scrollback. Mark only prompts that need
        # the interactive reader, without fetching replies on a rail refresh.
        reply_field = "a.item_json" if transcript else "NULL"
        rows = db.execute(f"""SELECT q.rollout_ordinal, q.turn_id, q.item_json, {reply_field},
              {timing_fields}, EXISTS(SELECT 1 FROM thread_items i
                WHERE i.thread_id=t.thread_id AND i.turn_id=t.turn_id AND ({VISIBLE}))
            FROM thread_items q LEFT JOIN thread_turns t
              ON t.thread_id=q.thread_id AND t.turn_id=q.turn_id
            LEFT JOIN thread_items a ON a.thread_id=t.thread_id AND a.turn_id=t.turn_id
              AND a.item_id=t.final_agent_item_id AND a.item_type='agentMessage'
            WHERE q.thread_id=? AND q.item_type='userMessage' ORDER BY q.rollout_ordinal""", (*TOOLS, thread))
        items = []
        previous = None
        for pos, turn, raw, reply, status, duration, completed, expandable in rows:
            text = question(raw)
            if not text:
                continue
            if items and previous == turn:
                items[-1]["answer"] = ""
                items[-1].pop("work", None)
            item = {"ordinal": pos, "text": text, "answer": json.loads(reply).get("text", "") if reply else ""}
            label = timing(status, duration, completed)
            if label:
                item["work"] = {"label": label, "expandable": bool(expandable)}
            items.append(item)
            previous = turn
        if not transcript:
            return [{"ordinal": p["ordinal"], "text": p["text"][:384],
                     "foldable": p.get("work", {}).get("expandable", False)} for p in items]
        return items


if __name__ == "__main__":
    try:
        base = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        args = sys.argv[3:]
        if args[:1] == ["work"] and len(args) in (2, 3):
            result = read(base, sys.argv[1], sys.argv[2], ordinal=int(args[1]),
                          detail=int(args[2]) if len(args) == 3 else None)
        else:
            result = read(base, sys.argv[1], sys.argv[2], args == ["transcript"],
                          inline=args == ["inline"])
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, OverflowError, AttributeError):
        result = None
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8", "replace"))
