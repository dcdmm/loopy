"""Time the bundled reader on generated logs, without opening a real agent store."""
import argparse
import json
import math
import os
from pathlib import Path
import socket
import statistics
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
READER = ROOT / "mods" / "loopy-sessions" / "sessions.py"


def fixture(home, count, *, chinese=False, messages=10):
    logs = home / ".pi/agent/sessions/sample"
    logs.mkdir(parents=True)
    project = home / "project"
    project.mkdir()
    for i in range(count):
        sid = f"00112233-4455-6677-8899-{i:012d}"
        records = [{"type": "session", "id": sid, "cwd": str(project)}]
        for j in range(messages):
            text = (f"第 {i} 个会话第 {j} 条 " + "这是用于测试会话正文搜索性能的短消息。" * 3
                    if chinese else f"sample {i} message {j} " + "alpha beta gamma delta " * 8)
            records.append({"type": "message", "message": {
                "role": "assistant" if j % 2 else "user", "content": text}})
        (logs / f"2026-01-02_{sid}.jsonl").write_text(
            "".join(json.dumps(row, ensure_ascii=not chinese) + "\n" for row in records), encoding="utf-8")


def measure(label, runs, task):
    times = []
    for i in range(runs + 1):
        start = time.perf_counter()
        result = task(i)
        if i:
            times.append(1000 * (time.perf_counter() - start))
    p95 = sorted(times)[math.ceil(runs * .95) - 1]
    print(f"{label:24s} {statistics.median(times):8.2f} {p95:8.2f}", flush=True)
    return result


def benchmark(home, count, runs, reuse, *, chinese=False):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CODEX_", "CLAUDE_", "PI_", "AGY_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), TEMP=str(home), TMP=str(home), TMPDIR=str(home))
    python = [sys.executable, "-I", "-B", "-S", "-X", "utf8"]

    def execute(*args):
        return subprocess.check_output([*python, *args], cwd=home, env=env, timeout=30)

    channel = None

    def read(**params):
        request = {"op": "list", "scope": "all", **params}
        if channel:
            channel.sendall((json.dumps(request) + "\n").encode())
            return json.loads(reader.readline())
        return json.loads(execute(READER, json.dumps(request)))

    def miss(i):
        before = None
        while True:
            query = f"未出现的关键词{i}" if chinese else f"zebra_absent_{i}"
            page = read(query=query, before=before)
            assert page["rows"] == []
            before = page["before"]
            if not before:
                return

    assert Path(execute("-c", "import pathlib;print(pathlib.Path.home())").decode().strip()) == home
    print(f"{sys.platform} Python {sys.version.split()[0]}, {count} Pi sessions, {runs} runs + 1 warm-up")
    print(f"{'milliseconds':24s} {'p50':>8s} {'p95':>8s}")
    measure("interpreter", runs, lambda i: execute("-c", "pass"))
    first = measure("recent", runs, lambda i: read(limit=12))
    assert len(first["rows"]) == min(count, 12)
    refs = [{k: row[k] for k in ("agent", "key", "cwd", "id", "updated")} for row in first["rows"]]
    latest = measure("latest", runs, lambda i: read(op="latest", rows=refs))
    assert len(latest["latest"]) == len(refs)
    preview = measure("preview", runs, lambda i: read(op="preview", **refs[i % len(refs)]))
    assert preview["messages"]
    same = measure("unchanged", runs, lambda i: read(limit=12, since=first["stamp"]))
    assert same.get("unchanged")
    measure("search (no match)", runs, miss)

    if reuse:
        endpoint = read(limit=12, reuse=True).get("worker")
        if not endpoint:
            raise RuntimeError("Local reader unavailable")
        link = socket.create_connection(("127.0.0.1", endpoint["port"]), timeout=30)
        with link as channel, link.makefile("rb") as reader:
            if reader.readline(128) != (endpoint["hello"] + "\n").encode():
                raise RuntimeError("Unexpected reader")
            channel.sendall((endpoint["key"] + "\n").encode())
            summaries = measure("warm latest", runs, lambda i: read(op="latest", rows=refs))
            assert summaries == latest
            page = measure("warm preview", runs, lambda i: read(op="preview", **refs[i % len(refs)]))
            assert page == preview
            recent = measure("warm recent", runs, lambda i: read(limit=12))
            check = measure("warm unchanged", runs, lambda i: read(limit=12, since=first["stamp"]))
            assert recent == first and check == same
            measure("warm search (no match)", runs, miss)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, default=1000)
    parser.add_argument("--messages", type=int, default=10, help="messages per session for long-log searches")
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--reuse", action="store_true", help="also run the private loopback reader")
    parser.add_argument("--chinese", action="store_true", help="use UTF-8 Chinese messages and queries")
    args = parser.parse_args()
    if min(args.count, args.runs, args.messages) < 1:
        parser.error("count, runs and messages must be positive")
    if os.name == "nt" and ROOT.drive.startswith("\\\\"):
        parser.error("Run in a local Windows checkout. The reader rejects network shares.")
    with tempfile.TemporaryDirectory(prefix="sessions-bench-", dir=ROOT) as folder:
        base = Path(folder)
        fixture(base, args.count, chinese=args.chinese, messages=args.messages)
        benchmark(base, args.count, args.runs, args.reuse, chinese=args.chinese)
