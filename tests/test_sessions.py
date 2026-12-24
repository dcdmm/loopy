"""End-to-end request routing against private, synthetic session stores."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

MOD = Path(__file__).resolve().parents[1] / "mods/loopy-sessions"
with patch.object(sys, "path", [str(MOD), *sys.path]):
    import live_sessions
    import sessions


def sid(n):
    return f"00112233-4455-6677-8899-{n:012d}"


def write(path, *rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(row, ensure_ascii=False) for row in rows), encoding="utf-8")
    return path


def ref(row):
    return {k: row[k] for k in ("key", "agent", "id", "cwd")}


class SessionRequests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "测试 Home"
        self.repo = self.home / "my project"
        self.sub = self.repo / "src"
        self.sub.mkdir(parents=True)
        (self.repo / ".git").write_text("gitdir: ../linked-worktree")
        self.other = self.home / "my project backup"
        self.other.mkdir()
        isolate = patch.dict(os.environ, {k: "" for k in (
            "CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR")})
        isolate.start()
        self.addCleanup(isolate.stop)
        proc = patch.object(live_sessions, "_PROC", self.home / "fake-proc")
        proc.start()
        self.addCleanup(proc.stop)

    def pi(self, n=1, cwd=None, texts=("你好", "答复")):
        path = self.home / ".pi/agent/sessions/p folder" / f"2026-01-02_{sid(n)}.jsonl"
        return write(path, {"type": "session", "id": sid(n), "cwd": str(cwd or self.repo)},
                     *({"type": "message", "message": {"role": "assistant" if i % 2 else "user", "content": text}}
                       for i, text in enumerate(texts)))

    def claude(self):
        path = self.home / ".claude/projects/example" / f"{sid(2)}.jsonl"
        meta = {"sessionId": sid(2), "cwd": str(self.sub)}
        return write(path, {**meta, "type": "user", "message": {"role": "user", "content": "  修复\n  界面  "}},
                     {**meta, "type": "assistant", "message": {"role": "assistant", "stop_reason": "tool_use",
                        "content": [{"type": "text", "text": "checking now"}, {"type": "tool_use", "name": "hidden-tool"}]}},
                     {**meta, "type": "user", "message": {"role": "user", "content": [
                         {"type": "tool_result", "content": "secret result"}]}},
                     {**meta, "type": "assistant", "message": {"role": "assistant", "content": [
                         {"type": "thinking", "text": "private-thought"},
                         {"type": "text", "text": "Answer Straße 标签"}]}})

    def request(self, op="list", **kw):
        with patch.object(sys, "path", [str(MOD), *sys.path]):
            return sessions.request({"op": op, **kw}, self.home)

    def test_current_worktree_not_sibling_project_or_unrelated_agent(self):
        self.pi()
        self.claude()
        self.pi(3, self.other)
        result = self.request(scope="project", cwd=str(self.sub))
        self.assertEqual(result["root"], str(self.repo))
        self.assertEqual({r["id"] for r in result["rows"]}, {sid(1), sid(2)})
        self.assertEqual(len(self.request(scope="all", agent="pi")["rows"]), 2)
        self.assertEqual(self.request(agent="claude")["rows"][0]["title"], "修复 界面")
        self.assertIn("error", self.request(scope="project", cwd=""))
        self.assertIn("error", self.request(scope="project", cwd="relative"))
        self.assertIn("error", self.request(query="x" * 257))

    def cached_search(self, cache, query, **filters):
        request = {"op": "list", "query": query, **filters}
        with patch.object(sys, "path", [str(MOD), *sys.path]):
            return sessions.scan(request, self.home, cache=cache)

    def test_cached_search_uses_the_same_turns_and_never_reopens_a_hit(self):
        self.pi(texts=("ask", "answer " + "x" * 70000 + " behind preview"))
        self.claude()
        self.pi(3, self.other, texts=("other", 'Quote "foo" and \\bar'))
        cache = sessions.json_store.SearchCache()
        cases = [
            ("missing", {}), ("behind preview", {}), ("STRASSE", {}), ("标签", {}),
            ('"foo"', {}), ("\\bar", {}), ("hidden-tool", {}), ("private", {}),
            ("secret result", {}), ("修复", {}), ("other", {"scope": "project", "cwd": str(self.repo)}),
            ("alias", {"nameMatches": ["pi/" + sid(1)]}),
        ]
        expected = [self.request(query=query, **opts) for query, opts in cases]
        self.assertIn("behind preview", expected[1]["rows"][0]["match"])
        self.assertEqual(self.cached_search(cache, "warm up")["rows"], [])
        self.assertEqual(len(cache.entries), 3)
        with patch.object(Path, "open", side_effect=AssertionError("reopened a cached log")):
            for (query, filters), page in zip(cases, expected):
                with self.subTest(query=query):
                    self.assertEqual(self.cached_search(cache, query, **filters), page)

    def test_unicode_search_skips_json_decoding_only_for_definite_misses(self):
        path = self.pi(texts=("问题", "答复 Straße", "路径/文件\t地址", [
            {"type": "text", "text": "段落一"}, {"type": "text", "text": "段落二"}],
            [{"type": "image", "name": "照片"}]))
        path.write_bytes(path.read_bytes().replace(b"/", b"\\/"))
        cache = sessions.json_store.SearchCache()
        self.assertEqual(self.cached_search(cache, "不存在")["rows"], [])
        with patch.object(sessions.json_store, "_record", side_effect=AssertionError("decoded a miss")):
            self.assertEqual(self.cached_search(cache, "换个关键词")["rows"], [])
        for query in ("答复", "STRASSE", "路径/文件", "文件\t地址", "一\n段落二", "[image]"):
            with self.subTest(query=query):
                page = self.request(query=query)
                self.assertEqual(len(page["rows"]), 1)
                self.assertEqual(self.cached_search(cache, query), page)

        path.write_bytes(path.read_bytes().replace("答复".encode(), br"\u7b54\u590d"))
        self.assertEqual(self.cached_search(cache, "答复"), self.request(query="答复"))
        path.write_bytes(path.read_bytes().replace(br"\u7b54\u590d", "答复".encode()) + b"\n\xff")
        self.assertEqual(self.cached_search(cache, "答复"), self.request(query="答复"))

    def test_search_revalidates_append_replacement_rename_and_removal(self):
        cache = sessions.json_store.SearchCache()
        path = self.pi(texts=("title", "old"))
        def search(query):
            return self.cached_search(cache, query, agent="pi")["rows"]

        self.assertTrue(search("old"))
        with path.open("a", encoding="utf-8") as fp:
            fp.write("\n" + json.dumps({"type": "message", "message": {"role": "assistant", "content": "added"}}))
        self.assertTrue(search("added"))
        previous = path.stat()
        replacement = path.with_suffix(".new")
        replacement.write_bytes(path.read_bytes().replace(b"added", b"fresh"))
        os.utime(replacement, ns=(previous.st_atime_ns, previous.st_mtime_ns))
        os.replace(replacement, path)
        self.assertFalse(search("added"))
        key = search("fresh")[0]["key"]
        renamed = path.rename(path.with_name("renamed.jsonl"))
        self.assertNotEqual(search("fresh")[0]["key"], key)
        self.assertEqual(len(cache.entries), 1)
        renamed.unlink()
        self.assertFalse(search("fresh"))
        self.assertEqual(cache.size, 0)

    def test_search_limits_retained_files_and_scans_oversized_logs_normally(self):
        paths = [self.pi(i, texts=("title", "answer")) for i in range(5)]
        self.pi(10, texts=("large", "x" * 5000 + "answer"))
        for count, size in ((2, 4096), (20, paths[0].stat().st_size * 2)):
            cache = sessions.json_store.SearchCache()
            cache.MAX_FILES, cache.MAX_BYTES, cache.MAX_FILE = count, size, 1024
            expected = self.request(query="answer")
            for i in range(3):
                self.assertEqual(self.cached_search(cache, "answer"), expected)
                self.assertEqual(len(cache.entries), 2)
                self.assertLessEqual(cache.size, size)
                self.assertEqual(cache.size, sum(p.stat().st_size for _, p in cache.entries))

    def test_search_budget_grows_only_for_searchable_logs_and_stays_bounded(self):
        cache = sessions.json_store.SearchCache()
        cache.BASE_BYTES, cache.MAX_BYTES = 8192, 12288
        texts = ("prompt", "x" * 3100 + "answer")
        paths = [self.pi(i, texts=texts) for i in range(2)]
        self.assertEqual(self.cached_search(cache, "answer"), self.request(query="answer"))
        self.assertEqual(cache.budget, cache.BASE_BYTES)
        paths.append(self.pi(2, texts=texts))
        self.assertEqual(len(self.cached_search(cache, "answer")["rows"]), 3)
        self.assertGreater(cache.size, cache.BASE_BYTES)
        with patch.object(Path, "open", side_effect=AssertionError("reopened a cached log")):
            self.assertFalse(self.cached_search(cache, "missing")["rows"])
        paths.append(self.pi(3, texts=texts))
        self.assertEqual(self.cached_search(cache, "answer"), self.request(query="answer"))
        self.assertEqual(len(cache.entries), 3)
        self.assertLessEqual(cache.size, cache.MAX_BYTES)
        for path in paths[1:]:
            path.unlink()
        self.assertEqual(len(self.cached_search(cache, "answer")["rows"]), 1)
        self.assertEqual(cache.budget, cache.BASE_BYTES)
        self.assertEqual(cache.size, paths[0].stat().st_size)

    def test_large_log_cache_only_rules_out_misses_and_rechecks_visible_turns(self):
        cache = sessions.json_store.SearchCache()
        path = self.pi(cwd=self.other, texts=("prompt", "early hit", "正文" * 46000,
            "末尾 Straße", 'Quote "foo" and \\bar', "路径/文件\t地址", [
                {"type": "text", "text": "段落一"}, {"type": "text", "text": "段落二"}],
            [{"type": "image", "name": "私密图片"}]))
        path.write_bytes(path.read_bytes().replace(b"/", b"\\/"))
        self.assertGreater(path.stat().st_size, cache.MAX_FILE)
        self.assertFalse(self.cached_search(cache, "missing", scope="project", cwd=str(self.repo))["rows"])
        for query in ("prompt", "early hit", "末尾"):
            self.assertEqual(self.cached_search(cache, query), self.request(query=query))
        self.assertEqual(cache.size, 0)
        self.assertFalse(self.cached_search(cache, "missing")["rows"])
        self.assertGreater(cache.size, 0)
        with patch.object(Path, "open", side_effect=AssertionError("reopened a definite miss")):
            self.assertFalse(self.cached_search(cache, "另一个关键词")["rows"])
        for query in ("STRASSE", "末尾", '"foo"', "\\bar", "路径/文件", "文件\t地址", "一\n段落二", "[image]"):
            with self.subTest(query=query):
                page = self.request(query=query)
                self.assertEqual(len(page["rows"]), 1)
                self.assertEqual(self.cached_search(cache, query), page)
        self.assertFalse(self.cached_search(cache, "私密图片")["rows"])
        with path.open("a", encoding="utf-8") as fp:
            fp.write("\n" + json.dumps({"type": "message", "message": {"role": "assistant", "content": "新增"}}))
        self.assertTrue(self.cached_search(cache, "新增")["rows"])
        self.assertEqual(cache.size, 0)

    def test_large_log_cache_reserves_space_for_small_logs_and_skips_oversized_files(self):
        cache = sessions.json_store.SearchCache()
        long = self.pi(1, texts=("prompt", "x" * cache.MAX_FILE + "end"))
        small = self.pi(2)
        os.utime(small, (1700000000,) * 2)
        cache.MAX_BYTES = long.stat().st_size + 1024
        self.assertFalse(self.cached_search(cache, "missing")["rows"])
        self.assertEqual(set(cache.entries), {("pi", small)})
        self.pi(1, texts=("prompt", "x" * sessions.json_store.HEAD, "末尾"))
        cache = sessions.json_store.SearchCache()
        self.assertFalse(self.cached_search(cache, "missing")["rows"])
        self.assertEqual(set(cache.entries), {("pi", small)})
        self.assertEqual(self.cached_search(cache, "末尾"), self.request(query="末尾"))

    @unittest.skipIf(os.name == "nt", "Windows symlink creation needs extra permissions")
    def test_cached_folder_cannot_be_substituted_by_a_symlink(self):
        path = self.pi(texts=("prompt", "answer"))
        cache = sessions.json_store.SearchCache()
        self.assertTrue(self.cached_search(cache, "answer")["rows"])
        moved = path.parent.rename(self.home / "outside")
        path.parent.symlink_to(moved, target_is_directory=True)
        self.assertFalse(self.cached_search(cache, "answer")["rows"])
        self.assertEqual(cache.size, 0)

    def test_recent_limit_stops_opening_logs_and_keeps_a_valid_cursor(self):
        for i in range(20):
            self.pi(i)
        with patch.object(sessions, "read", wraps=sessions.read) as read:
            recent = self.request(scope="all", limit=12)
            self.assertEqual(read.call_count, 12)
        rest = self.request(scope="all", before=recent["before"])
        self.assertEqual(recent["rows"] + rest["rows"], self.request(scope="all")["rows"])
        self.assertEqual(len(self.request(limit=-1)["rows"]), 20)

    def test_history_first_screen_and_tail_match_full_page_and_refresh_stamp(self):
        for i in range(112):
            path = self.pi(i)
            os.utime(path, (1700000000 + i,) * 2)
        options = dict(agent="pi", scope="project", cwd=str(self.sub))
        full = self.request(**options)
        with patch.object(sessions, "read", wraps=sessions.read) as read, \
                patch.object(sessions.time, "monotonic", return_value=0):
            head = self.request(**options, headLimit=13, latestLimit=13)
            self.assertEqual(len(head["rows"]), 13)
            self.assertEqual(len(head["latest"]), 13)
            self.assertEqual(read.call_count, 26)
        tail = self.request(**options, before=head["before"], limit=87)
        self.assertEqual(head["rows"] + tail["rows"], full["rows"])
        self.assertEqual(tail["before"], full["before"])
        self.assertEqual(head["stamp"], full["stamp"])
        self.assertTrue(self.request(**options, since=head["stamp"])["unchanged"])
        self.assertEqual(len(self.request(**options, before=tail["before"])["rows"]), 12)

    def test_sparse_project_can_paint_after_one_match_without_losing_older_rows(self):
        for i in range(10):
            path = self.pi(i, self.repo if i in (2, 5) else self.other)
            os.utime(path, (1700000000 + i,) * 2)
        options = dict(agent="pi", scope="project", cwd=str(self.repo))
        with patch.object(sessions.time, "monotonic", side_effect=[0] + [0.09] * 10):
            head = self.request(**options, headLimit=10)
        self.assertEqual([r["id"] for r in head["rows"]], [sid(5)])
        tail = self.request(**options, before=head["before"])
        self.assertEqual([r["id"] for r in tail["rows"]], [sid(2)])
        for invalid in (0, 25, True, 1.5, "1"):
            self.assertEqual(len(self.request(**options, headLimit=invalid)["rows"]), 2)
        self.assertEqual(len(self.request(**options, query="你好", headLimit=1)["rows"]), 2)

    def test_pins_outside_recent_do_not_scan_intervening_logs_or_consume_slots(self):
        for i in range(55):
            path = self.pi(i)
            os.utime(path, (1700000000 + i,) * 2)
        all_rows = self.request()["rows"]
        first, old = all_rows[0], all_rows[-1]
        wanted = [first["key"], old["key"], "deleted", "../../unknown"]
        with patch.object(sessions, "read", wraps=sessions.read) as read:
            page = self.request(limit=12, pinned=wanted)
            self.assertEqual(read.call_count, 14)
        self.assertEqual(page["rows"], [*all_rows[:13], old])
        scoped = self.request(limit=12, pinned=wanted, scope="project", cwd=str(self.sub))
        self.assertEqual(scoped["rows"], page["rows"])
        self.assertEqual(self.request(before=page["before"])["rows"], all_rows[13:])
        self.assertEqual(self.request(limit=2, pinned=wanted, query="你好")["rows"], all_rows[:2])
        self.assertEqual(self.request(pinned=wanted, agent="claude")["rows"], [])
        (self.other / ".git").mkdir()
        self.assertEqual(self.request(pinned=wanted, scope="project", cwd=str(self.other))["rows"], [])

    def test_unchanged_refresh_skips_log_reads_and_respects_filters_and_pins(self):
        for i in range(4):
            os.utime(self.pi(i), (1700000000 + i,) * 2)
        self.claude()
        old = self.request(agent="pi")["rows"][-1]
        pinned = dict(agent="pi", limit=1, pinned=[old["key"]])
        project = dict(scope="project", cwd=str(self.sub))
        for args in ({}, pinned, project, dict(project, agent="pi")):
            stamp = self.request(**args)["stamp"]
            with patch.object(sessions, "read", side_effect=AssertionError("opened a session")):
                self.assertEqual(self.request(**args, since=stamp), {"unchanged": True, "stamp": stamp})
        page = self.request(**pinned)
        stamp = page["stamp"]
        self.assertEqual(page["rows"][-1], old)
        for change in (dict(limit=2), dict(pinned=[]), dict(agent="claude"), project):
            fresh = self.request(**{**pinned, **change}, since=stamp)
            self.assertNotEqual(fresh["stamp"], stamp)
            self.assertIn("rows", fresh)
        for change in (dict(query="你好"), dict(before=page["before"])):
            fresh = self.request(**pinned, **change, since=stamp)
            self.assertTrue(fresh["rows"])
            self.assertNotIn("stamp", fresh)

    def test_list_index_reuses_only_unchanged_rows_and_detects_every_file_change(self):
        index = sessions.ListIndex()
        older, newest = self.pi(1), self.pi(2)
        os.utime(older, (1700000000,) * 2)
        os.utime(newest, (1700000001,) * 2)

        def check(**options):
            request = {"op": "list", "agent": "pi", **options}
            result = sessions.scan(request, self.home, index=index)
            self.assertEqual(result, sessions.request(request, self.home))
            return result

        initial = check()
        saved = index.ordered
        self.assertTrue(check(since=initial["stamp"])["unchanged"])
        self.assertIs(index.ordered, saved)
        self.assertIn("rows", check(since=initial["stamp"], limit=1))
        with older.open("a", encoding="utf-8") as fp:
            fp.write("\n" + json.dumps({"type": "message", "message": {"role": "assistant", "content": "new"}}))
        os.utime(older, (1700000002,) * 2)
        changed = check(since=initial["stamp"])
        self.assertEqual(changed["rows"][0]["id"], sid(1))
        self.assertIs(index.ordered[1], saved[0])
        renamed = older.rename(older.with_name("renamed.jsonl"))
        moved = check(since=changed["stamp"])
        self.assertNotEqual(changed["rows"][0]["key"], moved["rows"][0]["key"])
        renamed.unlink()
        removed = check(since=moved["stamp"])
        self.assertEqual(len(removed["rows"]), 1)
        self.pi(3)
        self.assertEqual(len(check(since=removed["stamp"])["rows"]), 2)
        old = index.ordered
        index.until = 0
        check()
        self.assertIsNot(index.ordered[0], old[0])
        index.MAX_FILES = 1
        index.until = 0
        check()
        self.assertEqual(index.files, {})
        self.assertIsNone(index.ordered)

    def test_index_never_reuses_body_data_on_a_same_timestamp_file_replacement(self):
        index = sessions.ListIndex()
        cache = sessions.json_store.SearchCache()
        path = self.pi(texts=("prompt", "before"))
        req = {"agent": "pi", "query": "before"}
        self.assertTrue(sessions.scan(req, self.home, cache=cache, index=index)["rows"])
        version = path.stat()
        other = path.with_suffix(".new")
        other.write_bytes(path.read_bytes().replace(b"before", b"latest"))
        os.utime(other, ns=(version.st_atime_ns, version.st_mtime_ns))
        os.replace(other, path)
        self.assertFalse(sessions.scan(req, self.home, cache=cache, index=index)["rows"])

    def test_refresh_detects_old_edits_and_replacements_even_with_same_latest_time(self):
        empty = self.request(limit=1)["stamp"]
        old = self.pi(1)
        os.utime(old, (1700000000,) * 2)
        new = self.pi(2)
        os.utime(new, (1700000005,) * 2)
        first = self.request(limit=1, since=empty)
        os.utime(old, (1700000001,) * 2)
        edited = self.request(limit=1, since=first["stamp"])
        old.rename(old.with_name(f"2026-01-02_{sid(3)}.jsonl"))
        replaced = self.request(limit=1, since=edited["stamp"])
        self.assertEqual(first["rows"], edited["rows"])
        self.assertEqual(edited["rows"], replaced["rows"])
        self.assertEqual(len({empty, first["stamp"], edited["stamp"], replaced["stamp"]}), 4)

    def test_refresh_detects_codex_index_rename_without_a_timestamp_change(self):
        store = self.home / ".codex"
        store.mkdir()
        with closing(sqlite3.connect(store / "state_5.sqlite")) as db:
            db.execute("CREATE TABLE threads(id TEXT, cwd TEXT, name TEXT, first_user_message TEXT, updated_at INTEGER)")
            db.execute("INSERT INTO threads VALUES (?,?,?,?,?)", (sid(1), str(self.repo), "old", "first", 1720000000))
            db.commit()
            stamp = self.request(agent="codex")["stamp"]
            index = sessions.ListIndex()
            refresh = dict(agent="codex", since=stamp)
            self.assertTrue(sessions.scan(refresh, self.home, index=index)["unchanged"])
            with patch.object(sessions, "read", side_effect=AssertionError("opened a session")):
                self.assertTrue(self.request(agent="codex", since=stamp)["unchanged"])
            db.execute("UPDATE threads SET name='renamed'")
            db.commit()
        renamed = self.request(agent="codex", since=stamp)
        self.assertEqual(sessions.scan(refresh, self.home, index=index), renamed)
        self.assertFalse(index.files)
        self.assertIsNone(index.ordered)
        self.assertEqual(renamed["rows"][0]["title"], "renamed")
        self.assertNotEqual(renamed["stamp"], stamp)
        self.assertFalse((store / "thread_history_1.sqlite").exists())

    def test_cancelled_queries_stop_at_batch_boundaries_and_do_not_poison_the_next_search(self):
        for i in range(80):
            self.pi(i, texts=("prompt", f"answer {i}"))
        signal = self.home / "data" / ("loopy-sessions-cancel-" + sid(1))
        script = self.home / "mods/loopy-sessions/sessions.py"
        index = sessions.ListIndex()
        cache = sessions.json_store.SearchCache()
        req = dict(agent="pi", query="missing", cancel=sid(1))
        clock = [1.0]
        reads = []
        original = cache.read

        def read(agent, path):
            reads.append(path)
            if len(reads) == 10:
                signal.mkdir(parents=True)
                clock[0] += .030
            return original(agent, path)

        with patch.object(sessions, "__file__", str(script)), \
                patch.object(sessions.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(cache, "read", side_effect=read):
            self.assertTrue(sessions.scan(req, self.home, index=index, cache=cache)["cancelled"])
            self.assertEqual(len(reads), 16)
            self.assertTrue(sessions.scan(req, self.home)["cancelled"])
            self.assertEqual(sessions.scan(dict(req, cancel="../" + sid(1)), self.home)["rows"], [])
            self.assertEqual(len(sessions.scan(dict(req, query="", limit=12), self.home)["rows"]), 12)
            signal.rmdir()
            fresh = sessions.scan(dict(req, query="answer 79"), self.home, index=index, cache=cache)
            self.assertEqual([row["id"] for row in fresh["rows"]], [sid(79)])

    def test_only_a_local_click_wakes_a_warm_identity_check(self):
        signal = self.home / "data" / ("loopy-sessions-jump-" + sid(1))
        script = self.home / "mods/loopy-sessions/sessions.py"
        with patch.object(sessions, "__file__", str(script)), patch.object(live_sessions, "running", return_value={}) as lookup:
            for invalid in ["../../invalid", "", 42]:
                self.assertEqual(self.request("running", gate=invalid), {})
            with patch.object(sessions.time, "monotonic", side_effect=[0, 1.1]):
                self.assertEqual(self.request("running", gate=sid(1)), {})
            lookup.assert_not_called()
            signal.mkdir(parents=True)
            self.assertEqual(self.request("running", gate=sid(1)), {"confirmed": sid(1), "running": {}})
            lookup.assert_called_once()
            self.assertEqual(list(signal.iterdir()), [])

    def test_search_visible_conversation_only_no_tools_logs_or_identifiers_leak(self):
        self.claude()
        self.pi()
        for query in ("STRASSE", "标签"):
            rows = self.request(query=query)["rows"]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["match"], "Answer Straße 标签")
            self.assertNotIn(".jsonl", json.dumps(rows))
            self.assertNotIn("messages", rows[0])
        for query in ("private-thought", "hidden-tool", "secret result"):
            self.assertEqual(self.request(query=query)["rows"], [])
        self.assertEqual(self.request(query=sid(1))["rows"][0]["id"], sid(1))
        self.assertEqual(self.request(query="  SRC ")["rows"][0]["id"], sid(2))

    def test_custom_title_match_keeps_agent_and_project_boundaries(self):
        self.pi()
        self.claude()
        self.pi(3, self.other)
        args = dict(query="custom name", nameMatches=["pi/" + sid(1), "pi/" + sid(2), "pi/" + sid(3)])
        rows = self.request(scope="project", cwd=str(self.sub), **args)["rows"]
        self.assertEqual([r["id"] for r in rows], [sid(1)])
        self.assertEqual(self.request(agent="claude", **args)["rows"], [])

    def test_cursor_stable_at_equal_mtimes_and_across_filtered_matches(self):
        for i in range(1, 8):
            path = self.pi(i, texts=(f"📁 问题 {i}", "only odd" if i % 2 else "other"))
            os.utime(path, (1720000000, 1720000000))
        with patch.object(sessions, "PAGE", 2):
            for query, expected in (("", range(1, 8)), ("ONLY Odd", range(1, 8, 2))):
                before, ids = None, []
                for _ in range(8):
                    page = self.request(query=query, before=before)
                    self.assertLessEqual(len(page["rows"]), 2)
                    ids.extend(r["id"] for r in page["rows"])
                    if not page["before"]:
                        break
                    self.assertNotEqual(page["before"], before)
                    before = json.loads(json.dumps(page["before"]))
                self.assertCountEqual(ids, [sid(n) for n in expected])

    def test_preview_navigation_and_long_unicode_match(self):
        texts = [f"message {i}" for i in range(sessions.TURNS * 3)]
        texts[5] = "x" * 4000 + "匹配字符" + "y" * 4000
        self.pi(texts=texts)
        session = ref(self.request()["rows"][0])
        last = self.request("preview", **session)
        self.assertEqual(last["total"], len(texts))
        self.assertEqual(last["messages"][-1]["text"], texts[-1])
        self.assertIsNone(last["later"])
        prev = self.request("preview", **session, start=last["earlier"])
        self.assertEqual(prev["later"], last["start"])
        self.assertEqual(self.request("preview", **session, start=prev["later"]), last)
        hit = self.request("preview", **session, query="匹配字符")
        self.assertIn("匹配字符", hit["messages"][1]["text"])
        self.assertLessEqual(len(hit["messages"][1]["text"]), 3202)
        self.assertEqual(hit["messages"][1]["role"], "assistant")

    def test_explicit_quotes_read_full_visible_text_and_skip_unanswered_prompts(self):
        text = "结果 " + "a" * 5000 + " 最后一行"
        self.pi(texts=["ask", text, "next question"])
        row = ref(self.request()["rows"][0])
        self.assertNotIn("最后一行", self.request("preview", **row)["messages"][1]["text"])
        self.assertEqual(self.request("preview", **row, quote="select")["messages"][1]["text"], text)
        newest = self.request("preview", **row, quote="latest")
        self.assertEqual(newest["start"], 1)
        self.assertEqual(newest["messages"], [{"role": "assistant", "text": text}])
        self.assertEqual(self.request("preview", **row, quote="source", start=1, anchor=newest["anchor"])["text"], text)
        self.assertIn("error", self.request("preview", **dict(row, id=sid(42)), quote="latest"))
        self.pi(texts=["ask", "x" * 12001])
        self.assertIn("error", self.request("preview", **row, quote="latest"))
        self.assertTrue(self.request("preview", **row, quote="select")["messages"][1]["unavailable"])
        self.pi(texts=["only question"])
        self.assertIn("error", self.request("preview", **row, quote="latest"))

    def test_latest_reply_never_includes_tool_or_reasoning_content(self):
        self.claude()
        row = ref(self.request()["rows"][0])
        result = self.request("preview", **row, quote="latest")
        self.assertEqual(result["messages"], [{"role": "assistant", "text": "Answer Straße 标签"}])

    def test_recurring_identical_replies_require_a_known_position_to_open(self):
        self.pi(texts=["first", "done", "second" * 12000, "done"])
        row = ref(self.request()["rows"][0])
        answer = self.request("preview", **row, quote="latest")
        self.assertIsNone(answer["start"])
        args = {**row, "quote": "source", "anchor": answer["anchor"]}
        self.assertIn("error", self.request("preview", **args))
        self.assertEqual(self.request("preview", **args, start=3)["text"], "done")

    def test_search_opens_old_hit_and_links_full_original_across_pages(self):
        texts = [f"msg {i}" for i in range(1100)]
        texts[17] = "ß" * 2000 + "定位" + "记" * 3100
        self.pi(texts=texts)
        row = ref(self.request(query="定位")["rows"][0])
        page = self.request("preview", **row, quote="select", query="定位")
        self.assertEqual((page["start"], page["total"]), (16, 1100))
        msg = page["messages"][1]
        self.assertEqual(msg["match"], 2000)
        self.assertEqual(msg["matchLength"], 2)
        self.assertEqual(sessions.transcript.match_span("🙂Straße", "strasse"), (1, 6))
        self.assertIn("定位", msg["snippet"])
        self.assertEqual(msg["text"], texts[17])
        key = dict(**row, start=17, anchor=msg["anchor"])
        self.assertEqual(self.request("preview", **key, quote="source")["text"], texts[17])
        pair = self.request("preview", **key, quote="pair")
        self.assertEqual([m["text"] for m in pair["messages"]], texts[16:18])
        self.pi(texts=["moved", *texts])
        self.assertIn("error", self.request("preview", **key, quote="source"))
        self.assertIn("error", self.request("preview", **key, quote="pair"))

    def test_large_reply_can_be_opened_in_slices_but_never_quoted_as_a_snippet(self):
        text = "start " + "好" * 67000 + " end"
        self.pi(texts=["prompt", text])
        row = ref(self.request()["rows"][0])
        msg = self.request("preview", **row, quote="select", query="end")["messages"][1]
        self.assertTrue(msg["unavailable"])
        self.assertIn("end", msg["text"])
        args = dict(**row, quote="source", start=1, anchor=msg["anchor"])
        a = self.request("preview", **args)
        b = self.request("preview", **args, offset=a["after"])
        self.assertEqual(b["before"], 0)
        self.assertIsNone(b["after"])
        self.assertFalse(b["later"])
        first = self.request("preview", **row, quote="browse", start=0)
        self.assertEqual(first["text"], "prompt")
        self.assertTrue(first["later"])
        self.assertIn("error", self.request("preview", **row, quote="source", start=1))
        self.assertIn("error", self.request("preview", **row, quote="browse", start=2))
        self.assertEqual(a["text"] + b["text"], text)
        self.assertIn("end", self.request("preview", **args, match=msg["match"])["text"])

    def test_latest_reads_backwards_and_excludes_in_progress_tool_turns(self):
        for agent in ("pi", "claude"):
            path = self.pi() if agent == "pi" else self.claude()
            row = ref(self.request(agent=agent)["rows"][0])
            with path.open("a", encoding="utf-8") as stream:
                for role, content in (("user", "x" * 100000), ("assistant", [{"type": "text", "text": "checking"},
                                       {"type": "tool_use" if agent == "claude" else "toolCall"}])):
                    stream.write("\n" + json.dumps({"type": "message" if agent == "pi" else role,
                                                    "message": {"role": role, "content": content}}))
            with patch.object(sessions.json_store, "_tail_lines", wraps=sessions.json_store._tail_lines) as tail:
                result = self.request("preview", **row, quote="latest")
                tail.assert_called_once()
            self.assertIsNone(result["start"])
            text = "答复" if agent == "pi" else "Answer Straße 标签"
            self.assertEqual(result["messages"][0]["text"], text)
            self.assertEqual(self.request("preview", **row, quote="source", anchor=result["anchor"])["text"], text)

    def test_indexed_preview_uses_current_content_and_the_same_page_and_identity_checks(self):
        path = self.pi(texts=[f"turn {i}" for i in range(30)])
        index = sessions.ListIndex()
        row = ref(sessions.scan({"agent": "pi"}, self.home, index=index)["rows"][0])
        req = dict(op="preview", **row)

        def check(**changes):
            request = dict(req, **changes)
            expected = sessions.request(request, self.home)
            with patch.object(sessions.json_store, "entries", side_effect=AssertionError("walked store")):
                self.assertEqual(sessions.request(request, self.home, index=index), expected)
            return expected

        self.assertEqual(check()["start"], 20)
        self.assertEqual(check(quote="latest")["messages"][0]["text"], "turn 29")
        self.assertEqual(check(quote="select", start=4)["messages"][0]["text"], "turn 4")
        self.assertEqual(check(start=10)["earlier"], 0)
        self.assertEqual(check(query="turn 5")["start"], 4)
        self.assertIn("error", check(id=sid(2)))
        self.assertIn("error", check(cwd=str(self.other)))
        self.pi(texts=["updated", "new reply"])
        self.assertEqual(check(file="/untrusted.jsonl")["messages"][-1]["text"], "new reply")
        path.unlink()
        self.assertIn("error", sessions.request(req, self.home, index=index))

    def test_resume_uses_only_verified_file_and_rechecks_live_ownership(self):
        path = self.pi()
        session = ref(self.request()["rows"][0])
        reply = self.request("resume", **session, file="untrusted.jsonl", argv=["ignored"])
        self.assertEqual(reply, {"ready": True, "file": str(path)})
        one = {"address": "t1", "argv": ["pi", "--session", str(path)]}
        self.assertEqual(self.request("resume", **session, terminals=[one]), {"address": "t1"})
        self.assertEqual(self.request("resume", **session, terminals=[one, dict(one, address="t2")]), {"ambiguous": True})
        self.assertTrue(self.request("resume", **session, terminals=[])["ready"])

    def test_stale_keys_changed_metadata_or_missing_files_cannot_resume_or_preview(self):
        path = self.pi()
        session = ref(self.request()["rows"][0])
        with patch.object(live_sessions, "locate", side_effect=AssertionError("stale request")):
            for op in ("resume", "preview"):
                for invalid in ({"key": str(path)}, {"id": sid(2)}, {"cwd": str(self.other)}, {"agent": "claude"}):
                    self.assertIn("error", self.request(op, **{**session, **invalid}))
            self.pi(cwd=self.other)
            self.assertIn("error", self.request("resume", **session))
            self.assertIn("error", self.request("preview", **session))
            path.unlink()
            self.assertIn("error", self.request("resume", **session))

    def test_deleted_working_folder_leaves_history_readable(self):
        self.pi(cwd=self.other)
        session = ref(self.request()["rows"][0])
        self.other.rmdir()
        self.assertEqual(self.request("preview", **session)["total"], 2)
        self.assertIn("error", self.request("resume", **session))

    def test_codex_sql_and_jsonl_share_one_row_and_fallback_keeps_visible_messages(self):
        codex = self.home / ".codex"
        path = codex / "sessions/2026/01/01" / f"rollout-{sid(1)}.jsonl"
        write(path, {"type": "session_meta", "payload": {"id": sid(1), "cwd": str(self.repo)}},
              {"type": "event_msg", "payload": {"type": "user_message", "message": "from rollout"}},
              {"type": "event_msg", "payload": {"type": "agent_message", "message": "answer from file"}})
        cache = sessions.json_store.SearchCache()
        self.assertEqual(self.cached_search(cache, "answer from file"), self.request(query="answer from file"))
        self.assertEqual(len(cache.entries), 1)
        with closing(sqlite3.connect(codex / "state_5.sqlite")) as db:
            db.execute("CREATE TABLE threads(id TEXT, cwd TEXT, name TEXT, first_user_message TEXT, updated_at INTEGER)")
            db.executemany("INSERT INTO threads VALUES (?,?,?,?,?)", [
                (sid(1), str(self.repo), "SQLite title", "first", 1720000010),
                (sid(2), str(self.repo), "SQLite only", "second", 1720000000),
            ])
            db.commit()
        rows = self.request()["rows"]
        self.assertEqual([r["title"] for r in rows], ["SQLite title", "SQLite only"])
        self.assertEqual(self.request(query="answer from file")["rows"][0]["key"], rows[0]["key"])
        self.assertEqual(self.cached_search(cache, "answer from file"), self.request(query="answer from file"))
        self.assertEqual(cache.size, 0)
        self.assertEqual(self.request("preview", **ref(rows[0]))["messages"][-1]["text"], "answer from file")
        path.unlink()
        self.assertEqual(self.request()["rows"][0]["key"], rows[0]["key"])
        self.assertEqual(self.request("preview", **ref(rows[1]))["messages"][0]["text"], "second")
        self.assertFalse((codex / "thread_history_1.sqlite").exists())


if __name__ == "__main__":
    unittest.main()
