import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom } from "./mod-view.mjs";

const source = new URL("../mods/loopy-sessions/list-reader.js", import.meta.url);
const wsl = { wsl: "Ubuntu", windows: false };
const request = { op: "list", limit: 12 };
const key = "a".repeat(64), hello = "b".repeat(64);

function fixture({ greeting = hello, fail, refused = 0, reply = '{"rows":["\\u4e2d"]}' } = {}) {
  let now = 1000;
  const sockets = [], launches = [];
  const connect = async (host, port) => {
    assert.equal(host, "127.0.0.1");
    assert.equal(port, 55555);
    if (fail === "connect" || refused-- > 0) throw Error("no route");
    const chunks = [greeting.slice(0, 4), greeting.slice(4) + "\n"];
    const link = {
      writes: [], closed: false,
      close() { this.closed = true; },
      async write(data) {
        this.writes.push(data);
        if (data === key + "\n" || data === "\n") return;
        if (fail === "eof") return;
        chunks.push(reply.slice(0, 10), reply.slice(10) + "\n");
      },
      async read() { return chunks.length ? new TextEncoder().encode(chunks.shift()) : null; },
    };
    sockets.push(link);
    return link;
  };
  const { ListReader } = functionsFrom(source, { connect, Date: { now: () => now } }, ["ListReader"]);
  const reader = new ListReader(events().cx, async (where, req) => {
    launches.push({ where, req });
    return { rows: [where.wsl || "windows"], ...(req.reuse && { worker: { host: "unused", port: 55555, hello, key } }) };
  });
  return { reader, sockets, launches, advance: n => now += n };
}

test("reuse one authenticated connection, accept split replies and drop the endpoint on close", async () => {
  const { reader, sockets, launches } = fixture();
  const first = await reader.request(wsl, request);
  assert.equal(first.worker, undefined);
  for (const query of ["a", "line\nb", "你好"]) {
    const result = await reader.request(wsl, { ...request, query });
    assert.equal(result.rows[0], "中");
    assert.equal(JSON.parse(sockets[0].writes.at(-1)).query, query);
  }
  assert.equal(launches.length, 1);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].writes[0], key + "\n");
  reader.close();
  assert.ok(sockets[0].closed);
});

test("a different distribution, Windows or a long idle period gets a fresh process", async () => {
  const { reader, sockets, launches, advance } = fixture();
  for (const where of [wsl, { wsl: "Debian" }, { windows: true }, { windows: true }]) {
    const first = await reader.request(where, request);
    assert.equal(first.rows[0], where.wsl || "windows");
    await reader.request(where, request);
    if (where.windows) advance(40000);
  }
  assert.equal(launches.length, 4);
  assert.ok(sockets.slice(0, -1).every(s => s.closed));
  reader.close();
});

test("WSL port forwarding may arrive late without delaying or replaying reads", async () => {
  const { reader, sockets, launches } = fixture({ refused: 2 });
  const retries = [];
  reader.cx.timer.after = (ms, run) => {
    if (ms < 1200) retries.push(run);
    return { cancel() {} };
  };
  await reader.request(wsl, request);
  const preview = { op: "preview", key: "first" };
  await reader.request(wsl, preview);
  assert.equal(launches[1].req, preview);
  retries.shift()();
  await reader.request(wsl, { ...request, query: "early", cancel: "id" });
  assert.equal(reader.cancel("id"), false);
  retries.shift()();
  assert.equal((await reader.request(wsl, request)).rows[0], "中");
  assert.equal(launches.length, 3);
  assert.deepEqual(sockets[0].writes, [key + "\n", JSON.stringify(request) + "\n"]);
  reader.close();
});

test("retries stop on close, after a bounded wait or before authentication on native hosts", async () => {
  for (const mode of ["close", "exhaust", "native", "wrong greeting"]) {
    const { reader, sockets } = fixture(mode === "wrong greeting" ? { greeting: "no" } : { fail: "connect" });
    const retries = [];
    reader.cx.timer.after = (ms, run) => {
      const job = { ms, run, cancel() { this.cancelled = true; } };
      if (ms < 1200) retries.push(job);
      return job;
    };
    await reader.request(mode === "native" ? { windows: true } : wsl, request);
    const state = reader.current;
    await state.ready;
    if (mode === "close") {
      reader.close();
      assert.ok(retries[0].cancelled);
      retries[0].run();
      assert.equal(retries.length, 1);
    } else if (mode === "exhaust") {
      let elapsed = 0;
      while (retries.length) {
        const job = retries.shift();
        elapsed += job.ms;
        assert.ok(elapsed > 0 && elapsed <= 1200);
        job.run();
        await state.ready;
      }
      assert.ok(elapsed && reader.retryAt > 0);
    } else assert.equal(retries.length, 0);
    assert.equal(reader.current, null);
    assert.ok(sockets.every(link => link.closed && !link.writes.length));
  }
});

test("only an existing idle list connection can serve snippets", async () => {
  const { reader, sockets, launches } = fixture({ reply: '{"latest":{"k":{"text":"hello"}}}' });
  const latest = { op: "latest", rows: [{ key: "k" }] };
  await reader.request(wsl, latest);
  assert.equal(launches[0].req.reuse, undefined);
  assert.equal(sockets.length, 0);
  await reader.request(wsl, request);
  const pending = reader.request(wsl, latest);
  await reader.request(wsl, latest); // busy reader
  assert.equal((await pending).latest.k.text, "hello");
  for (const op of ["resume", "running", "peer-answer"]) await reader.request(wsl, { op });
  assert.deepEqual(sockets[0].writes, [key + "\n", JSON.stringify(latest) + "\n"]);
  assert.deepEqual(launches.map(job => job.req.op), ["latest", "list", "latest", "resume", "running", "peer-answer"]);
  await reader.request({ windows: true }, latest);
  assert.equal(launches.at(-1).req.reuse, undefined);
  assert.ok(sockets[0].closed);
});

test("idle summaries never start a process on cold, busy, broken or expired connections", async () => {
  for (const fail of [undefined, "eof"]) {
    const { reader, sockets, launches, advance } = fixture({ fail, reply: '{"latest":{}}' });
    const idle = () => reader.request(wsl, { op: "latest", rows: [] }, { idleOnly: true });
    assert.equal(await idle(), null);
    await reader.request(wsl, request);
    await reader.current.ready;
    assert.ok(reader.canPrefetch());
    const batch = idle();
    assert.equal(await idle(), null);
    assert.equal(!!(await batch)?.latest, !fail);
    advance(39000);
    assert.ok(!reader.canPrefetch());
    assert.equal(await idle(), null);
    assert.equal(launches.length, 1);
    assert.equal(sockets[0].writes.length, 2);
    reader.close();
  }
});

test("bad handshake, unreachable worker and interrupted replies fall back exactly once", async () => {
  for (const config of [{ greeting: "wrong" }, { fail: "connect" }, { fail: "eof" }, { reply: "broken" }]) {
    const { reader, sockets, launches } = fixture(config);
    await reader.request(wsl, request);
    const result = await reader.request(wsl, request);
    assert.equal(result.rows[0], "Ubuntu");
    assert.equal(launches.length, 2);
    assert.equal(launches[1].req.reuse, undefined);
    if (config.greeting) assert.equal(sockets[0].writes.length, 0);
    assert.ok(sockets.every(s => s.closed));
    await reader.request(wsl, request);
    assert.equal(launches[2].req.reuse, undefined);
    reader.close();
  }
});

test("preview forwards the query and page, falling back once on disconnect", async () => {
  const preview = { op: "preview", key: "key", agent: "pi", id: "id", cwd: "/project", start: 10, query: "问" };
  for (const fail of [undefined, "eof"]) {
    const { reader, sockets, launches } = fixture({ fail, reply: '{"messages":[],"start":10}' });
    await reader.request(wsl, request);
    const result = await reader.request(wsl, preview);
    assert.deepEqual(JSON.parse(sockets[0].writes.at(-1)), preview);
    if (fail) {
      assert.equal(launches.length, 2);
      assert.equal(launches[1].req, preview);
    } else {
      assert.equal(launches.length, 1);
      assert.equal(result.start, 10);
    }
    reader.close();
  }
});

test("a failed query does not break a healthy channel or get executed twice", async () => {
  const { reader, sockets, launches } = fixture({ reply: '{"error":"Search up to 256 characters."}' });
  await reader.request(wsl, request);
  await assert.rejects(reader.request(wsl, { ...request, query: "q".repeat(257) }), /256/);
  assert.equal(launches.length, 1);
  assert.equal(sockets[0].closed, false);
  reader.close();
});

test("cancel just the active query and keep the next reply aligned", async () => {
  const { reader, sockets, launches } = fixture();
  await reader.request(wsl, request);
  await reader.current.ready;
  const link = sockets[0];
  const pending = reader.request(wsl, { ...request, cancel: "early", query: "old" });
  assert.equal(reader.cancel("early"), true);
  assert.ok((await pending).cancelled);
  assert.deepEqual(link.writes, [key + "\n"]);

  const send = link.write.bind(link);
  let sent, release;
  const writing = new Promise(resolve => { sent = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  link.write = async data => {
    if (data !== "\n") { sent(); await gate; }
    await send(data);
  };
  const search = { ...request, query: "discard", cancel: "current" };
  const result = reader.request(wsl, search);
  await writing;
  assert.equal(reader.cancel("early"), false);
  assert.equal(reader.cancel("current"), true);
  assert.equal(reader.cancel("current"), true);
  release();
  await result;
  assert.deepEqual(link.writes.slice(1), [JSON.stringify(search) + "\n", "\n"]);
  assert.equal(reader.cancel("current"), false);
  assert.equal((await reader.request(wsl, request)).rows[0], "中");
  assert.equal(launches.length, 1);
  reader.close();
});
