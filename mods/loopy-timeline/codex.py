"""Read the current Codex thread's prompts, optionally with final replies for inline history."""
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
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


def read(home, thread, cwd, transcript=False):
    if not re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", thread) or not cwd:
        return None
    with database(home, "state_5.sqlite") as db:
        entry = db.execute("SELECT cwd FROM threads WHERE id=? AND archived=0", (thread,)).fetchone()
        if not entry or project_path(entry[0]) != project_path(cwd):
            return None
    with database(home, "thread_history_1.sqlite") as db:
        if not transcript:
            # Codex indexes userMessage separately from tools and model output.
            rows = db.execute("""SELECT rollout_ordinal, item_json FROM thread_items
                WHERE thread_id=? AND item_type='userMessage' ORDER BY rollout_ordinal""", (thread,))
            return [{"ordinal": pos, "text": text[:384]} for pos, raw in rows if (text := question(raw))]
        # Keep interrupted turns. The final item ID excludes intermediate
        # messages, reasoning and tool calls, even when the turn was steered.
        rows = db.execute("""SELECT q.rollout_ordinal, q.turn_id, q.item_json, a.item_json
            FROM thread_items q LEFT JOIN thread_turns t
              ON t.thread_id=q.thread_id AND t.turn_id=q.turn_id
            LEFT JOIN thread_items a ON a.thread_id=t.thread_id AND a.turn_id=t.turn_id
              AND a.item_id=t.final_agent_item_id AND a.item_type='agentMessage'
            WHERE q.thread_id=? AND q.item_type='userMessage' ORDER BY q.rollout_ordinal""", (thread,))
        items = []
        previous = None
        for pos, turn, raw, reply in rows:
            text = question(raw)
            if not text:
                continue
            if items and previous == turn:
                items[-1]["answer"] = ""
            items.append({"ordinal": pos, "text": text, "answer": json.loads(reply).get("text", "") if reply else ""})
            previous = turn
        return items


if __name__ == "__main__":
    try:
        base = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        result = read(base, sys.argv[1], sys.argv[2], sys.argv[3:] == ["transcript"])
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError):
        result = None
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8", "replace"))
