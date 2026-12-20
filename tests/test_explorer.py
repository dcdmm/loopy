"""Exercise the same helper that Files sends to Python on Windows and in WSL."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "mods" / "file-explorer" / "scan.py"
spec = importlib.util.spec_from_file_location("explorer_scan", SCRIPT)
scan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scan)


class DirectoryScan(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_exclusions_apply_to_files_folders_and_prefetched_entries(self):
        (self.root / "__pycache__").mkdir()
        (self.root / "src" / "__pycache__" / ".git").mkdir(parents=True)
        (self.root / "src" / "__pycache__-notes").touch()
        (self.root / "src" / "nested").mkdir()
        (self.root / "src" / "nested" / "__pycache__").touch()
        filters = scan.Excludes(["**/__pycache__"])
        with patch.object(scan.time, "monotonic", return_value=0):
            batch = scan.scan(self.root, [""], filters)
        self.assertEqual(batch["listing"], [("", [("src", "d")])])
        ahead = dict(batch["ahead"])
        self.assertEqual(dict(ahead["src"]), {"nested": "d", "__pycache__-notes": "f"})
        self.assertEqual(ahead["src/nested"], [])
        listing = dict(scan.scan(self.root, ["src", "src/__pycache__"], filters)["listing"])
        self.assertEqual(listing["src"], ahead["src"])
        self.assertEqual(listing["src/__pycache__"], [])
        for disabled in (None, scan.Excludes([])):
            listing = dict(scan.scan(self.root, ["src", "src/nested"], disabled)["listing"])
            self.assertIn(("__pycache__", "g"), listing["src"])
            self.assertEqual(listing["src/nested"], [("__pycache__", "f")])

    def test_path_segments_case_and_excluded_ancestors(self):
        filters = scan.Excludes(["out", "**/target/**", "src/**/b?/cache", "**/*.tmp", "a[b].js"])
        self.assertTrue(filters.for_folder("")("out"))
        self.assertTrue(filters.for_folder("")("a[b].js"))
        self.assertFalse(filters.for_folder("")("ab.js"))
        self.assertFalse(filters.for_folder("src")("out"))
        self.assertTrue(filters.for_folder("src")("target"))
        self.assertIsNone(filters.for_folder("src/target/subdir"))
        self.assertTrue(filters.for_folder("src/b1")("cache"))
        self.assertTrue(filters.for_folder("src/lib/sub/b2")("cache"))
        self.assertFalse(filters.for_folder("src/lib/b12")("cache"))
        self.assertTrue(filters.for_folder("src")("note.tmp"))
        self.assertFalse(filters.for_folder("src")("note.TMP"))
        folded = scan.Excludes(["**/TEMP", "Src/*.Tmp"], fold=True)
        self.assertTrue(folded.for_folder("src")("Temp"))
        self.assertTrue(folded.for_folder("SRC")("NOTE.TMP"))

    def test_hidden_entries_do_not_consume_the_scan_budget(self):
        for i in range(12):
            (self.root / f"skip{i}").touch()
        for name in ("a", "b"):
            (self.root / name).touch()
        with patch.object(scan, "PER_FOLDER", 2), patch.object(scan, "TOTAL", 2):
            result = scan.scan(self.root, [""], scan.Excludes(["**/skip*"]))
        self.assertCountEqual(dict(result["listing"])[""], [("a", "f"), ("b", "f")])

    def test_open_folders_and_git_markers(self):
        folder = self.root / "代码 and 'quotes'"
        (folder / "worktree").mkdir(parents=True)
        (folder / "worktree" / ".git").touch()
        (folder / ".git").mkdir()
        (folder / "a file.ts").touch()
        (folder / "omit.log").touch()
        paths = ["", folder.name, "removed"]
        raw = subprocess.check_output([sys.executable, "-I", "-B", "-S", "-c", SCRIPT.read_text(encoding="utf8"),
                                       "--exclude", json.dumps({"patterns": ["**/*.log"], "fold": False}),
                                       str(self.root), json.dumps(paths)])
        result = json.loads(raw)
        listing = dict(result["listing"])
        self.assertEqual(listing[""], [[folder.name, "g"]])
        self.assertEqual(dict(listing[folder.name]), {"worktree": "g", "a file.ts": "f"})
        self.assertEqual(listing["removed"], [])
        self.assertNotIn(folder.name, dict(result["ahead"]))

    def test_only_prefetch_nearby_project_folders(self):
        (self.root / "src" / "lib" / "deep").mkdir(parents=True)
        (self.root / ".private").mkdir()
        large = self.root / "node_modules"
        large.mkdir()
        (large / "package.json").touch()
        with patch.object(scan.time, "monotonic", return_value=0):
            result = scan.scan(self.root, [""])
            self.assertEqual(set(dict(result["ahead"])), {"src", "src/lib"})
            explicit = scan.scan(self.root, ["", "node_modules"])
            self.assertEqual(dict(explicit["listing"])["node_modules"], [("package.json", "f")])
            with patch.object(scan.os.path, "expanduser", return_value=str(self.root)):
                self.assertFalse(scan.scan(str(self.root) + os.sep, [""])["ahead"])

    def test_no_prefetch_through_directory_links(self):
        try:
            (self.root / "loop").symlink_to(self.root, target_is_directory=True)
        except OSError:
            self.skipTest("symlinks are not available")
        result = scan.scan(self.root, [""])
        self.assertEqual(dict(result["listing"])[""], [("loop", "d")])
        self.assertFalse(result["ahead"])

    def test_a_slow_neighbor_never_produces_a_partial_cached_listing(self):
        folder = self.root / "slow"
        folder.mkdir()
        (folder / "a").touch()
        (folder / "b").touch()
        with patch.object(scan.time, "monotonic", side_effect=[0, 0, 0.01, 0.05]):
            result = scan.scan(self.root, [""])
        self.assertEqual(dict(result["listing"])[""], [("slow", "d")])
        self.assertFalse(result["ahead"])

    def test_read_limits_keep_one_truncation_marker_per_directory(self):
        for name in ("a", "b"):
            (self.root / name).mkdir()
            for i in range(5):
                (self.root / name / str(i)).touch()
        with patch.object(scan, "PER_FOLDER", 2), patch.object(scan, "TOTAL", 4):
            listing = dict(scan.scan(self.root, ["a", "b"])["listing"])
        self.assertEqual([len(rows) for rows in listing.values()], [3, 3])

    def test_look_ahead_is_bounded(self):
        for i in range(45):
            (self.root / str(i)).mkdir()
        with patch.object(scan.time, "monotonic", return_value=0):
            self.assertEqual(len(scan.scan(self.root, [""])["ahead"]), 32)

    def test_worker_reuses_one_process_for_independent_requests_and_stops(self):
        channel = self.root / "scan-test"
        channel.mkdir()
        project = self.root / "demo project"
        folder = project / "组件"
        folder.mkdir(parents=True)
        (folder / "old.txt").touch()
        (folder / "omit.log").touch()

        def receive(n):
            reply = channel / f"{n}.json"
            until = time.monotonic() + 4
            while not reply.exists() and time.monotonic() < until:
                self.assertIsNone(proc.poll())
                time.sleep(0.01)
            return json.loads(reply.read_bytes())

        with subprocess.Popen([sys.executable, "-I", "-B", "-S", "-c", SCRIPT.read_text(encoding="utf8"),
                               "--exclude", json.dumps({"patterns": ["**/*.log"], "fold": False}),
                               "--serve", str(project), str(channel)]) as proc:
            try:
                # A partial write must neither block later requests nor get a partial answer.
                (channel / "1.req").write_bytes(b'[""]')
                (channel / "2.req").write_bytes('["组件"]\n'.encode())
                self.assertEqual(receive(2)["listing"], [["组件", [["old.txt", "f"]]]])
                self.assertFalse((channel / "1.json").exists())
                (folder / "old.txt").rename(folder / "new.txt")
                with (channel / "1.req").open("ab") as part:
                    part.write(b"\n")
                self.assertEqual(receive(1)["listing"], [["", [["组件", "d"]]]])
                (channel / "3.req").write_bytes('["组件"]\n'.encode())
                self.assertEqual(receive(3)["listing"], [["组件", [["new.txt", "f"]]]])
                (channel / "4.req").write_bytes(b'["../"]\n')
                self.assertIsNone(receive(4))
            finally:
                if proc.poll() is None:
                    (channel / "stop").touch()
                self.assertEqual(proc.wait(timeout=4), 0)
        self.assertFalse(channel.exists())

    def test_worker_releases_the_channel_when_idle(self):
        channel = self.root / "scan-idle"
        channel.mkdir()
        scan.serve(self.root, channel, idle=0.01)
        self.assertFalse(channel.exists())

    def test_worker_rejects_non_tree_paths(self):
        for paths in [[], "src", [None], ["/etc"], [".."], ["a/../b"], ["./dir"], ["a\0b"]]:
            self.assertFalse(scan.valid_request(paths))
        self.assertTrue(scan.valid_request(["", "a b/中文", ".config"]))
        if os.name == "nt":
            self.assertFalse(scan.valid_request(["C:/other"]))
            self.assertFalse(scan.valid_request([r"folder\..\other"]))
