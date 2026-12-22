"""A skipped screenshot must not join the replies of two separate turns."""
from contextlib import closing
import sqlite3
import unittest
from unittest.mock import patch

import test_peer_result as peer
from test_peer_result import REQUEST, SINCE, field, planner, question, sessions, sid, user, write


class PeerBoundaries(unittest.TestCase):
    setUp = peer.PeerResult.setUp
    get = peer.PeerResult.get
    replies = peer.PeerResult.replies
    pi = peer.PeerResult.pi

    def check_followup(self, agent, expected="original"):
        # Compare can still show the marked reply. Delivery must never
        # forward it or the new answer once a new user turn has begun.
        worker = self.replies(worker={"agent": agent})["worker"]
        self.assertEqual(worker.get("text"), expected)
        self.assertIsNone(self.get(agent))

    def test_pi_skipped_image_ends_the_marked_turn(self):
        image = [{"type": "image", "data": "A" * sessions.json_store.HEAD}]
        path = self.pi(("user", REQUEST), ("assistant", "original"), ("user", image), ("assistant", "next"))
        self.check_followup("pi")
        ordinary = sessions.read("pi", path, None, full=True)["messages"]
        self.assertEqual([m["text"] for m in ordinary], [REQUEST, "original", "next"])
        self.pi(("user", REQUEST), ("user", image), ("assistant", "next"))
        self.check_followup("pi", None)

    def test_do_not_join_the_head_and_tail_of_a_skipped_transcript(self):
        self.pi(("user", REQUEST), ("assistant", "original"),
                *(("toolResult", "t" * 120) for _ in range(6)), ("user", "new task"),
                *(("toolResult", "s" * 120) for _ in range(6)), ("assistant", "next"))
        with patch.multiple(sessions.json_store, HEAD=400, SCAN=950):
            self.check_followup("pi")

    def test_large_tool_output_does_not_hide_the_final_answer(self):
        blob = "A" * sessions.json_store.HEAD
        self.pi(("user", REQUEST), ("toolResult", blob), ("assistant", "original"))
        self.assertEqual(self.get(), "original")
        write(self.home / ".claude/projects/project" / f"{sid(1)}.jsonl",
              {"type": "user", "sessionId": sid(1), "cwd": str(self.home), "message": {"content": REQUEST}},
              {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "content": blob}]}},
              {"type": "assistant", "message": {"content": "original"}})
        self.assertEqual(self.get("claude"), "original")
        write(self.home / ".codex/sessions" / f"rollout-{sid(1)}.jsonl",
              {"type": "session_meta", "payload": {"id": sid(1), "cwd": str(self.home)}},
              {"type": "event_msg", "payload": {"type": "user_message", "message": REQUEST}},
              {"type": "response_item", "payload": {"type": "function_call_output", "output": blob}},
              {"type": "event_msg", "payload": {"type": "agent_message", "message": "original"}})
        self.assertEqual(self.get("codex"), "original")

    def test_codex_sqlite_skipped_image_ends_the_marked_turn(self):
        root = self.home / ".codex"
        root.mkdir()
        with closing(sqlite3.connect(root / "state_5.sqlite")) as db:
            db.execute("CREATE TABLE threads(id TEXT,cwd TEXT,first_user_message TEXT,updated_at INTEGER)")
            db.execute("INSERT INTO threads VALUES (?,?,?,?)", (sid(1), str(self.home), REQUEST, SINCE // 1000))
            db.commit()
        with closing(sqlite3.connect(root / "thread_history_1.sqlite")) as db:
            db.executescript("""
                CREATE TABLE thread_items(thread_id,turn_id,item_id,rollout_ordinal,item_type,item_json);
                CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,final_agent_item_id);
            """)
            db.executemany("INSERT INTO thread_turns VALUES (?,?,?,?)", [(sid(1), 1, 1, 2), (sid(1), 2, 3, 4)])
            db.executemany("INSERT INTO thread_items VALUES (?,?,?,?,?,?)", [
                (sid(1), 1, 1, 1, "userMessage", question(REQUEST)),
                (sid(1), 1, 2, 2, "agentMessage", '{"text":"original"}'),
                (sid(1), 2, 3, 3, "userMessage", question("A" * 2097152)),
                (sid(1), 2, 4, 4, "agentMessage", '{"text":"next"}'),
            ])
            db.commit()
        self.check_followup("codex")

    def test_antigravity_skipped_image_ends_the_marked_turn(self):
        path = self.home / ".gemini/antigravity-cli/conversations" / f"{sid(1)}.db"
        path.parent.mkdir(parents=True)
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE trajectory_meta (cascade_id);
                CREATE TABLE trajectory_metadata_blob (id,data);
                CREATE TABLE steps (idx INTEGER PRIMARY KEY,step_type,step_payload);
            """)
            db.execute("INSERT INTO trajectory_meta VALUES (?)", (sid(1),))
            db.execute("INSERT INTO trajectory_metadata_blob VALUES ('main',?)", (field(7, self.home.as_uri()),))
            steps = [user(REQUEST), planner("original"), user("A" * 2097152), planner("next")]
            db.executemany("INSERT INTO steps VALUES (?,?,?)", [(i, *step) for i, step in enumerate(steps)])
            db.commit()
            self.check_followup("agy")
            # Image-only input may have no accompanying text.
            db.execute("UPDATE steps SET step_payload=? WHERE idx=2", (user("")[1],))
            db.commit()
            self.check_followup("agy")
