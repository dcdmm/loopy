import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "./mod-view.mjs";

const source = name => new URL("../mods/loopy-sessions/" + name + ".js", import.meta.url);
const plain = obj => JSON.parse(JSON.stringify(obj));
const id = "11223344-1234-1234-9876-123456789abc";
const row = { key: "one", id, title: "新的对话", agent: "codex", cwd: "/usr/project", updated: Date.now() };
const second = { ...row, key: "two", id: id.replace("1", "7") };

function fixture() {
  const body = { id: "panel-body", active: "sessions" };
  const side = { id: "sidebar", children: [body] };
  const space = { active: true, id: "space", tabs: [{ id: "tab" }], folder: "/usr" };
  const pane = { pane: "p1", tab: "tab", terminal: "t1", cwd: row.cwd };
  const settings = { wsl: "Ubuntu" };
  const focus = { pane: pane.pane, space: "space", terminal: "t1" };
  const run = [], exec = [], terminals = [], spaces = [space];
  const host = {
    layout: () => ({ children: [side] }), checking: () => false, focused: () => focus, panes: () => [pane],
    reportedAgents: () => [], spaces: () => spaces, terminals: () => terminals, settings: () => settings, window: () => ({ platform: "windows" }),
    run: (...args) => run.push(plain(args)), appHome: () => "\\\\?\\C:\\Herdr App",
    exec: async (...args) => { exec.push(plain(args)); return { code: 0, stdout: '{"rows":[]}' }; },
  };
  const api = functionsFrom(source("reader"), host, ["agents", "reference", "location", "read", "launch", "localTerminals", "resumeArgs", "liveRows"]);
  return { ...api, body, side, space, spaces, settings, pane, focus, run, exec, terminals, host };
}

test("reported status takes priority, an inferred Codex title also needs an exact local folder", () => {
  const f = fixture();
  f.terminals.push({ state: "live", address: "t1", status: "idle" }, { state: "live", address: "t2" });
  f.host.reportedAgents = () => [{ address: "t1", app: "codex", status: "waiting" }];
  const terminals = f.localTerminals();
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].status, "blocked");
  const link = { t1: { agent: "codex", id, cwd: "C:/Project" } };
  assert.equal(f.liveRows([row], terminals, link, false).size, 0);
  assert.equal(f.liveRows([{ ...row, cwd: "c:/project" }], terminals, link, true).size, 1);
  assert.equal(f.liveRows([{ ...row, cwd: "c:/project/sub" }], terminals, link, true).size, 0);
});

test("the sidebar divider keeps the current session location and visibility checks", () => {
  const f = fixture();
  const previous = f.location();
  assert.ok(previous);
  f.side.children = [{ id: "sidebar-content", children: [f.body] }, { id: "sidebar-divider" }];
  assert.deepEqual(f.location(), previous);
  f.body.active = "files";
  assert.equal(f.location(), null);
  f.body.active = "sessions";
  f.side.hidden = true;
  assert.equal(f.location(), null);
});

test("hidden, unrelated and remote panels never start the local session reader", async () => {
  const f = fixture();
  f.body.active = "projects";
  assert.equal(f.location(), null);
  f.body.active = "sessions";
  f.side.hidden = true;
  assert.equal(f.location(), null);
  f.side.hidden = false;
  f.space.machine = "remote";
  assert.ok(f.location().remote);
  f.space.machine = null;
  f.focus.terminal = "remote/t1";
  assert.ok(f.location().remote);
  assert.equal(f.exec.length, 0);
});

test("warm verification uses one empty signal and rejects missing or old acknowledgements", async () => {
  for (const confirmed of [id, "other", null]) {
    const paths = [];
    const fs = { mkdir: async path => paths.push(path), rmdir: async path => paths.push(path) };
    const { prepareJump } = functionsFrom(source("reader"), {
      appHome: () => "C:/Herdr", randomUUID: () => id, fs,
      exec: async (_, argv) => {
        const req = JSON.parse(argv.at(-1));
        assert.equal(req.gate, id);
        return { code: 0, stdout: JSON.stringify({ running: {}, confirmed }) };
      },
    }, ["prepareJump"]);
    const warm = prepareJump({ windows: true }, []);
    assert.deepEqual(paths, []);
    const result = await warm.confirm();
    assert.equal(!!result, confirmed === id);
    assert.deepEqual(paths, Array(2).fill("C:/Herdr/data/loopy-sessions-jump-" + id));
  }
});

test("the installed reader runs locally and user input is only a JSON argument on WSL and Windows", async () => {
  const f = fixture();
  const req = { op: "list", query: 'a "$(exit)" %xyz% & | ; 中文 🚀', cwd: row.cwd };
  await f.read(f.location(), req);
  const [cmd, argv, options] = f.exec[0];
  assert.equal(cmd, "/bin/sh");
  assert.equal(options.on, null);
  assert.ok(!argv[1].includes(req.query));
  assert.equal(argv.at(-2), "C:\\Herdr App/mods/loopy-sessions/sessions.py");
  assert.deepEqual(JSON.parse(argv.at(-1)), req);
  f.settings.wsl = null;
  await f.read(f.location(), req);
  assert.equal(f.exec[1][0], "py");
  assert.deepEqual(f.exec[1][1].slice(0, 6), ["-3", "-I", "-B", "-S", "-X", "utf8"]);
  assert.deepEqual(JSON.parse(f.exec[1][1].at(-1)), req);
  await assert.rejects(f.read(f.location(), { query: "x".repeat(25000) }), /Too many/);
});

test("only direct resume arguments are forwarded, never shell or prompt text or foreign terminals", () => {
  const f = fixture();
  for (const argv of [["echo", "codex", "resume", id], ["bash", "-c", "codex resume " + id],
    ["codex", "resume", id, "prompt"], ["pi", "--session", "a\nb.jsonl"], ["agy", "--conversation", "--help"]])
    assert.deepEqual(plain(f.resumeArgs(argv)), []);
  const file = "/folder o'ne & 2/中文.jsonl";
  for (const [argv, expected] of [
    [["/usr/bin/node", "/bin/codex.js", "--no-daemon", "resume", id, "--no-alt-screen"], ["codex", "resume", id]],
    [["agy.exe", "--conversation=" + id], ["agy", "--conversation", id]],
    [["pi", "--session", file], ["pi", "--session", file]],
    [["claude.cmd", "-r", id], ["claude", "-r", id]],
  ]) assert.deepEqual(plain(f.resumeArgs(argv)), expected);
  f.terminals.push({ state: "live", address: "remote/t3" }, { state: "dead", address: "t2" },
    { state: "live", address: "t1", argv: ["claude", "secret"], foreground: { name: "claude", argv: ["claude", "secret"] } });
  assert.deepEqual(Array.from(f.localTerminals(), t => t.address), ["t1"]);
  assert.ok(!JSON.stringify(f.localTerminals()).includes("secret"));
});

test("all four agents get literal argv at the recorded cwd and new spaces are pinned to local", () => {
  const f = fixture();
  const file = "/folder o'ne & 2/中文.jsonl";
  const ready = { ready: true, file };
  for (const [agent, argv] of Object.entries({ codex: ["codex", "resume", id], claude: ["claude", "--resume", id],
    agy: ["agy", "--conversation", id], pi: ["pi", "--session", file] })) {
    const cwd = row.cwd + "/sub dir";
    f.launch(f.location(), { ...row, cwd, agent }, ready, [], row.cwd);
    assert.deepEqual(f.run.pop(), ["tab.new", { folder: cwd, argv, space: f.space.id }]);
  }
  f.launch(f.location(), { ...row, cwd: "/usr/project-two" }, ready, [], row.cwd);
  assert.deepEqual(f.run.pop(), ["space.new", { folder: "/usr/project-two", argv: ["codex", "resume", id], machine: "" }]);
  const where = f.location();
  f.settings.wsl = null;
  f.launch(where, row, ready, []);
  assert.equal(f.run.length, 0);
  f.pane.cwd = "C:\\Projects\\Foo";
  f.launch(f.location(), { ...row, cwd: "c:/projects/FOO" }, ready, []);
  assert.equal(f.run.pop()[0], "tab.new");
  for (const invalid of [{ agent: "pi", cwd: "C:\\data" }, { id: "-x" }, { cwd: "relative" }])
    assert.throws(() => f.launch(f.location(), { ...row, ...invalid }, ready, []), /Invalid/);
});

test("running matches focus or peek, ambiguous matches and terminal races never create duplicates", () => {
  const f = fixture();
  const running = { state: "live", address: "t1", pid: 10, foreground: { name: "codex", pid: 11 } };
  f.terminals.push(running);
  const where = f.location(), before = f.localTerminals();
  const launch = result => f.launch(where, row, result, before);
  launch({ address: "t1" });
  assert.deepEqual(f.run.pop(), ["pane.focus", { pane: "p1" }]);
  f.pane.terminal = "t2";
  launch({ address: "t1" });
  assert.deepEqual(f.run.pop(), ["terminal.peek", { terminal: "t1" }]);
  assert.throws(() => launch({ ambiguous: true }), /already/);
  running.foreground.pid = 12;
  assert.throws(() => launch({ address: "t1" }), /changed/);
  assert.throws(() => launch({ ready: true }), /changed/);
  assert.equal(f.run.length, 0);
});
