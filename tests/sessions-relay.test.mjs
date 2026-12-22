import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { events, functionsFrom } from "./mod-view.mjs";

const file = name => new URL("../mods/loopy-sessions/" + name + ".js", import.meta.url);
const from = { address: "t1", agent: "codex", id: "a", created: 22 };
const to = { address: "t2", agent: "pi", created: 25 };
const initial = { t1: { turn: 4, status: "idle", roster: "pi t2, claude t3" }, t2: { turn: 6, status: "done" } };

function fixture(options = {}) {
  const { cx, settle } = events();
  const calls = [], notices = [], reads = [];
  const tokens = new Set();
  const { delegation } = functionsFrom(file("delegations"), { randomUUID }, ["delegation"]);
  const job = delegation({}, from, to, ["Codex Lead", "Pi Review"]);
  const stages = [];
  const live = structuredClone(initial);
  const api = functionsFrom(file("relay"), {
    randomUUID, notify: notice => notices.push(notice),
    hc: async args => {
      const terminal = args.at(-2), info = live[terminal], turn = info.turn;
      calls.push(args);
      stages.push(job.stage);
      assert.equal(args[0], "send");
      assert.ok(!args.includes("--force"));
      assert.equal(args.at(-3), "--");
      if (args.includes("--wait")) {
        info.turn++;
        info.status = "done";
        tokens.add(args.at(-1).match(/\[Loopy request (\w{32})\]/)[1]);
      }
      const wait = { reason: "status", status: "done", terminal, turn: turn + 1 };
      const result = { turn, wait, started: true };
      options.respond?.(result, calls.length);
      return { code: 0, stdout: JSON.stringify(result) };
    },
    read: async (_, req) => {
      reads.push(req);
      assert.equal(req.op, "peer-answer");
      assert.ok(tokens.has(req.token));
      assert.ok(req.since > 0);
      options.onRead?.(live, reads.length);
      if (options.missing) return {};
      return { answer: req.agent === "codex" ? "context from A" : "answer from B" };
    },
  }, ["startRelay", "exchange"]);
  const check = async (t, turn) => {
    assert.equal(live[t.address].turn, turn);
    return { ...live[t.address] };
  };
  return { calls, reads, notices, settle, tokens, job, stages,
    start: () => api.startRelay(cx, {}, from, to, "请审查", initial, check, job) };
}

test("desktop relay uses each agent's actual response and delivers only one round", async () => {
  const f = fixture();
  assert.equal(f.start(), true);
  assert.equal(f.start(), false);
  await f.settle();
  assert.deepEqual(f.calls.map(a => a.at(-2)), ["t1", "t2", "t1"]);
  assert.deepEqual(f.calls.map(a => [...a.slice(0, -3)]), [
    ["send", "--json", "--if", "idle", "--wait", "--timeout", "180"],
    ["send", "--json", "--wait", "--timeout", "180"],
    ["send", "--json"],
  ]);
  assert.match(f.calls[0].at(-1), /请审查/);
  assert.match(f.calls[0].at(-1), /pi t2, claude t3/);
  assert.doesNotMatch(f.calls[1].at(-1), /claude t3/);
  assert.match(f.calls[1].at(-1), /context from A/);
  assert.match(f.calls[2].at(-1), /answer from B/);
  assert.equal(f.tokens.size, 2);
  assert.deepEqual(f.stages, ["sent", "working", "working"]);
  assert.equal(f.job.stage, "reviewing");
  assert.notEqual(f.reads[0].token, f.job.token);
  assert.equal(f.reads[1].token, f.job.token);
  assert.ok(f.calls[1].at(-1).startsWith("[Loopy request " + f.job.token + "]\n"));
  assert.ok(f.calls[2].at(-1).startsWith("[Loopy review " + f.job.token + "]\n"));
  assert.equal(f.reads[0].id, "a");
  assert.equal(f.reads[1].id, undefined);
  assert.equal(f.notices[0].title, "Codex Lead → Pi Review");
  assert.equal(f.notices[0].level, "success");
  assert.doesNotMatch(JSON.stringify([f.notices, f.job]), /answer from B|context from A|请审查/);
});

test("only a verified Codex conversation can change its title after a marked reply", async () => {
  async function route({ linked = true, before, after } = {}) {
    const calls = [];
    const terminals = ["codex", "pi"].map((agent, index) => ({
      pid: 100 + index, address: "t" + (index + 1), state: "live", created_ms: 10 + index,
      foreground: { name: agent, pid: 200 + index, argv: [agent], cwd: "/repo" },
      title: agent, turn: 0, status: "idle",
    }));
    const [lead] = terminals;
    const owner = { agent: "codex", id: "original", cwd: "/repo" };
    const reader = functionsFrom(file("reader"), {
      terminals: () => terminals, reportedAgents: () => [], panes: () => [], spaces: () => [],
      settings: () => ({}), window: () => ({ platform: "linux" }),
    }, ["agents", "localTerminals", "liveRows", "identities", "environment"]);
    const read = async (_, req) => {
      if (req.op === "running") return { running: { t1: owner } };
      if (req.agent === "codex") {
        lead.title = "Inspect model";
        after?.(lead, owner);
      }
      return { answer: "marked answer" };
    };
    const hc = async args => {
      if (args[0] === "get") {
        const t = terminals.find(t => t.address === args[2]);
        return { code: 0, stdout: JSON.stringify({ ...t, status: { state: t.status, app: t.foreground.name } }) };
      }
      const terminal = args.at(-2), t = terminals.find(t => t.address === terminal);
      calls.push(terminal);
      t.status = "done";
      const turn = t.turn++, wait = { reason: "status", status: t.status, terminal, turn: t.turn };
      return { code: 0, stdout: JSON.stringify({ turn, started: true, wait }) };
    };
    const { choices, recheck, verify } = functionsFrom(file("message"), { ...reader, hc, read },
      ["choices", "recheck", "verify"]);
    const { startRelay } = functionsFrom(file("relay"), { hc, read, randomUUID, notify() {} }, ["startRelay"]);
    const [from, to] = choices(reader.localTerminals());
    if (linked) Object.assign(from, { key: "row", id: owner.id, cwd: owner.cwd });
    const where = reader.environment(), snapshots = {}, { cx, settle } = events();
    assert.equal(await verify(where, [from, to], snapshots), null);
    before?.(lead);
    startRelay(cx, where, from, to, "task", snapshots, recheck(where), { token: "a".repeat(32) });
    await settle();
    return calls;
  }
  assert.deepEqual(await route(), ["t1", "t2", "t1"]);
  assert.deepEqual(await route({ before: t => t.title = "another" }), []);
  assert.deepEqual(await route({ linked: false }), ["t1"]);
  for (const after of [
    (_, owner) => owner.id = "another", t => t.foreground.pid++, t => t.foreground.cwd = "/elsewhere",
    t => t.foreground.argv = ["codex", "resume", "other"], t => t.turn++,
  ]) assert.deepEqual(await route({ after }), ["t1"], String(after));
});

test("a missing recorded reply starts the reader once and cannot trigger a resubmission", async () => {
  const f = fixture({ missing: true });
  f.start();
  await f.settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.reads.length, 1);
  assert.equal(f.job.stage, "unconfirmed");
  assert.equal(f.notices[0].level, "warning");
});

test("a changed peer, interrupted turn or missing answer stops forwarding", async () => {
  for (const [options, count] of [
    [{ onRead: live => live.t2.turn++ }, 1],
    [{ onRead: (live, n) => { if (n === 2) live.t1.turn++; } }, 2],
    [{ respond: r => r.wait.status = "blocked" }, 1],
    [{ respond: r => r.wait.terminal = "t3" }, 1],
    [{ respond: r => r.wait.reason = "timeout" }, 1],
    [{ respond: r => r.error = { kind: "status_mismatch" } }, 1],
    [{ respond: (r, n) => { if (n === 2) r.turn++; } }, 2],
    [{ respond: (r, n) => { if (n === 3) r.started = false; } }, 3],
    [{ respond: (r, n) => { if (n === 3) delete r.started; } }, 3],
    [{ respond: (r, n) => { if (n === 3) r.turn++; } }, 3],
    [{ respond: r => r.started = false }, 1],
    [{ missing: true }, 1],
  ]) {
    const f = fixture(options);
    assert.equal(f.start(), true);
    await f.settle();
    assert.equal(f.calls.length, count);
    assert.equal(f.notices[0].level, "warning");
    assert.equal(f.job.stage, "unconfirmed");
    assert.equal(f.start(), true);
    await f.settle();
    assert.equal(f.calls.length, count);
  }
});

test("Windows only-python installations and WSL paths with apostrophes are quoted", async () => {
  const probes = [];
  const { peerCommand } = functionsFrom(file("delegate"), {
    appHome: () => "\\\\?\\C:\\Users\\O'Brien\\herdr",
    exec: async (exe, args) => {
      probes.push(exe);
      if (exe === "py") throw Error("not installed");
      if (exe === "python") return { code: 0, stdout: "1" };
      assert.equal(args[1], "C:\\Users\\O'Brien\\herdr/mods/loopy-sessions/peers.py");
      return { code: 0, stdout: "/mnt/c/Users/O'Brien/herdr/mods/loopy-sessions/peers.py\n" };
    },
  }, ["peerCommand"]);
  assert.ok((await peerCommand({ windows: true })).startsWith("python -I -B -S -X utf8 'C:\\Users\\O''Brien"));
  assert.ok((await peerCommand({ wsl: "Ubuntu" })).includes("O'\\''Brien"));
  assert.deepEqual(probes, ["py", "python", "wslpath"]);
});
