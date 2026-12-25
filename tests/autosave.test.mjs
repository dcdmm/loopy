import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { events, functionsFrom, view } from "./mod-view.mjs";

const source = new URL("../mods/file-editor/main.js", import.meta.url);
const SAVES = Symbol.for("loopy.fileSaves.v1");

function editor(host = {}) {
  const { cx, settle } = events();
  const timers = new Map(), disk = new Map(), writes = [], notices = [];
  let now = 0, stored;
  cx.timer.after = (ms, fn) => {
    timers.set(fn, now + ms);
    return { cancel: () => timers.delete(fn) };
  };
  function tick(ms) {
    now += ms;
    for (const [fn, at] of timers) if (at <= now) {
      timers.delete(fn);
      fn(cx);
    }
  }
  const ed = view(source, {
    checking: () => false, keys: () => [], panes: () => [], notify: m => notices.push(m),
    previews: { discard() {}, binary: () => false, format: () => null },
    theme: () => ({}), settings: () => ({}), edit: { indent: () => ({ size: 2, hard: false }) },
    EditorState: { new: ({ value }) => ({ value: () => value, on() {} }) },
    localStorage: { setItem(_key, json) { stored = JSON.parse(json); } },
    readTextFile: async path => disk.get(path) ?? null,
    async writeTextFile(path, text, base) {
      writes.push([path, text, base]);
      if ((disk.get(path) ?? null) !== base) throw Error("stale");
      disk.set(path, text);
    },
    ...host,
  });
  const side = { k: 1, find: { open: false } };
  Object.assign(ed, { docs: [], cur: side, sides: [side], serial: 0, found() {}, focus() {}, measure() {}, textStats() {}, head() {} });
  function open(path, extra = {}) {
    disk.set(path, "start");
    const state = { text: extra.text ?? "start", value() { return this.text; }, release() { this.released = true; } };
    const d = { id: path, name: path, path, side, state, text: "start", base: "start", head: null,
      diff: { marks: [] }, temporary: true, saving: false, dirty: false, ...extra };
    ed.docs.push(d);
    side.active = path;
    return d;
  }
  function type(d, text) { d.state.text = text; ed.changed(d, cx); }
  return { ed, cx, tick, settle, disk, writes, notices, open, type, stored: () => stored.open };
}

async function sourceEditor(path, text, parseMs = 0) {
  let time = 10000;
  const states = [];
  const f = editor({
    Date: { now: () => time },
    EditorState: { new(options) {
      if (options.language !== "txt") time += parseMs;
      const state = {
        options, text: options.value, handlers: {}, range: { start: 0, end: 0 },
        on(event, handle) { this.handlers[event] = handle; },
        selected_range() { return this.range; }, set_selected_range(range) { this.range = range; },
        value() { assert.ok(!this.released); return this.text; },
        set_value(text) { this.text = text; }, set_tab_size() {},
        set_soft_wrap(wrap) { this.wrap = wrap; }, focus() { this.focused = true; },
        release() { assert.ok(!this.released); this.released = true; },
      };
      states.push(state);
      return state;
    } },
  });
  f.disk.set(path, text);
  f.ed.load({ path }, f.cx);
  await f.settle();
  const d = f.ed.doc();
  assert.equal(d.error, null);
  return { ...f, d, states, toggle() { f.ed.command("toggle-syntax", f.cx); } };
}

test("long scripts avoid the first full parse and keep one native buffer through a typing burst", async () => {
  const text = await readFile(new URL("../install.py", import.meta.url), "utf8");
  const { d, states, type, tick, settle, writes } = await sourceEditor("install.py", text);
  assert.equal(states.length, 1);
  assert.equal(states[0].options.language, "txt");
  assert.equal(d.language, "py");
  assert.equal(d.fast, true);
  let value = text;
  for (const ch of "中文 🐍 abcdefghijklmnopqrstuvwxyz") {
    type(d, value += ch);
    tick(20);
  }
  assert.equal(states.length, 1);
  assert.equal(writes.length, 0);
  tick(1000);
  await settle();
  assert.deepEqual(writes, [["install.py", value, text]]);
  assert.equal(d.state, states[0]);
});

test("keep normal highlighting for small, cheap and read-only files, and respect language aliases", async () => {
  for (const [name, length, cost, language, fast] of [
    ["small.py", 500, 70, "py", false],
    ["large.ts", 34000, 0, "txt", true],
    ["data.json", 18000, 4, "json", false],
    ["large.rs", 26000, 38, "txt", true],
    ["notes.txt", 22000, 42, "txt", false],
    ["readonly.py", 400001, 90, "py", false],
  ]) {
    const { d, states, toggle } = await sourceEditor(name, "x".repeat(length), cost);
    assert.equal(d.state.options.language, language, name);
    assert.equal(Boolean(d.fast), fast, name);
    if (name === "large.rs") {
      assert.equal(states[0].released, true);
      toggle();
      assert.equal(d.state.options.language, "rs");
    }
    if (d.readonly || name === "notes.txt") {
      toggle();
      assert.equal(states.length, 1);
    }
  }
});

test("a syntax switch carries a pending native edit and the selection, and a peek retains undo", async () => {
  const base = "x".repeat(16000);
  const { d, states, toggle, tick, writes, settle, ed, cx } = await sourceEditor("app.ts", base);
  const first = d.state, range = { start: 1, end: 4 };
  first.text = "中文字符" + base;
  first.range = range;
  toggle();
  const highlighted = d.state;
  assert.equal(highlighted.options.language, "js");
  assert.equal(highlighted.text, first.text);
  assert.deepEqual(highlighted.range, range);
  assert.ok(highlighted.focused && d.dirty);
  ed.command("wrap", cx);
  toggle();
  assert.equal(d.state, first);
  assert.equal(first.wrap, false);
  assert.equal(states.length, 2);
  assert.equal(highlighted.released, undefined);
  highlighted.handlers.change({}, cx);
  tick(1000);
  await settle();
  assert.deepEqual(writes, [["app.ts", first.text, base]]);
  ed.releaseDoc(d);
  assert.ok(first.released && highlighted.released);
});

test("a new edit or reload invalidates an alternate buffer so it can never restore stale text", async () => {
  for (const external of [false, true]) {
    const { d, ed, type, cx, toggle } = await sourceEditor("demo.py", "x".repeat(11000));
    const first = d.state;
    toggle();
    if (external) ed.take(d, "new on disk", cx);
    else type(d, "new local draft");
    assert.equal(first.released, true);
    toggle();
    assert.notEqual(d.state, first);
    assert.equal(d.state.value(), external ? "new on disk" : "new local draft");
    assert.equal(d.dirty, !external);
  }
});

test("the toolbar offers faster typing when a small script grows without switching under the cursor", async () => {
  const { d, ed, type, cx, states } = await sourceEditor("demo.py", "print(1)");
  ed.button = (_t, _id, label, _tip, click) => ({ label, click });
  const button = () => ed.acts({}, d.side, d)[0];
  assert.equal(button(), undefined);
  type(d, "x".repeat(15000));
  assert.equal(button().label, "Fast typing");
  assert.equal(d.state, states[0]);
  button().click(cx);
  assert.equal(button().label, "Highlight");
  assert.equal(d.state.options.language, "txt");
});

test("each file saves one second after its last edit, even in a background tab", async () => {
  const memory = {};
  const { open, type, tick, settle, writes } = editor({ globalThis: memory });
  const a = open("one");
  type(a, "a");
  tick(600);
  type(a, "ab");
  tick(400);
  const b = open("two");
  type(b, "c");
  tick(599);
  assert.equal(writes.length, 0);
  tick(1);
  await settle();
  assert.deepEqual(writes, [["one", "ab", "start"]]);
  assert.ok(!a.temporary && !a.dirty && b.dirty);
  tick(400);
  await settle();
  assert.deepEqual(writes[1], ["two", "c", "start"]);
  assert.deepEqual(Array.from(memory[SAVES], s => s.path), ["one", "two"]);
  assert.equal(b.dirty, false);
});

test("hidden Herdr editors stop polling without stopping drafts or autosave", async () => {
  const mine = { tab: "edit", mod: "file-editor" }, shell = { tab: "edit", focused: true };
  for (const hidden of ["other tab", "zoomed sibling", "minimized", "inactive"]) {
    const win = { visible: hidden !== "minimized", active: hidden !== "inactive" };
    const focus = { tab: hidden === "other tab" ? "other" : "edit" };
    let checks = 0;
    const queries = [];
    shell.zoomed = hidden === "zoomed sibling";
    const { ed, open, type, tick, settle, cx, writes, stored } = editor({
      app: () => { checks++; return win; }, focused: () => focus, panes: () => [mine, shell],
      Date: { now: () => 10000 },
    });
    ed.tab = "edit";
    ed.look = d => queries.push("file " + d.path);
    ed.head = d => queries.push("git " + d.path);
    const d = open("one");
    type(d, "saved while hidden");
    ed.poll(cx);
    tick(800);
    assert.equal(stored()[0].draft, "saved while hidden");
    tick(200);
    await settle();
    assert.deepEqual(writes, [["one", "saved while hidden", "start"]]);
    const paused = checks;
    tick(60000);
    assert.equal(checks, paused);
    assert.deepEqual(queries, [], hidden);
    win.active = win.visible = true;
    shell.zoomed = false;
    focus.tab = "edit";
    ed.arrived(cx);
    ed.arrived(cx);
    assert.deepEqual(queries, []);
    tick(0);
    assert.deepEqual(queries, ["file one", "git one"]);
  }
});

test("returning to a visible split rechecks both local files once, then resumes the normal cadence", async () => {
  const focus = { tab: "edit" }, win = { visible: true, active: true };
  const panes = [{ tab: "edit", mod: "file-editor" }, { tab: "edit", focused: true }, { tab: "other", zoomed: true }];
  let now = 10000;
  const reads = [], git = [];
  const { ed, open, tick, settle, cx, disk } = editor({
    app: () => win, focused: () => focus, panes: () => panes, Date: { now: () => now },
    async readTextFile(path) { reads.push(path); return disk.get(path); },
  });
  ed.tab = "edit";
  ed.head = d => git.push(d.path);
  const a = open("one"), b = open("two");
  a.side.active = a.id;
  b.side = { active: b.id, find: { open: false } };
  ed.sides.push(b.side);
  Object.assign(a.state, { selected_range: () => ({ start: 0 }), set_value(text) { this.text = text; },
    set_tab_size() {}, set_selected_range() {} });
  const advance = async ms => { now += ms; tick(ms); await settle(); };
  ed.poll(cx);
  await settle();
  assert.deepEqual(reads, ["one", "two"]);
  focus.tab = "other";
  await advance(1000);
  disk.set(a.path, "edited by another app");
  focus.tab = "edit";
  ed.arrived(cx);
  win.visible = false; // Hidden again before the deferred check runs.
  await advance(0);
  assert.equal(reads.length, 2);
  win.visible = true;
  ed.arrived(cx);
  await advance(0);
  assert.equal(a.state.text, "edited by another app");
  assert.deepEqual(reads, ["one", "two", "one", "two"]);
  b.on = "remote";
  for (let i = 0; i < 4; i++) await advance(1000);
  assert.equal(reads.length, 4);
  await advance(1000);
  assert.deepEqual(reads, ["one", "two", "one", "two", "one"]);
  assert.deepEqual(git, reads);
});

test("a visible WSL file checks its stamp and HEAD together, with a full read once a minute", async () => {
  let now = 10000, probes = 0, reads = 0, key = "v1", oid = "old";
  const runs = [];
  const { ed, open, tick, settle, cx, disk } = editor({
    app: () => ({ active: true, visible: true }), Date: { now: () => now }, settings: () => ({ wsl: "Ubuntu" }),
    previews: { binary: () => false, async textCheck() { probes++; return { info: { key, size: 5 }, oid }; } },
    async readTextFile(path) { reads++; return disk.get(path) ?? null; },
    async exec(cmd, args) { runs.push([cmd, ...args]); return { code: 0, stdout: "before" }; },
  });
  delete ed.head;
  ed.mark = () => false;
  const d = open("/repo/file", { headAt: 0, oid });
  Object.assign(d.state, { selected_range: () => ({ start: 0 }), set_value(text) { this.text = text; },
    set_tab_size() {}, set_selected_range() {} });
  const advance = async () => { now += 5000; tick(5000); await settle(); };
  ed.poll(cx);
  await settle();
  for (let n = 0; n < 11; n++) await advance();
  assert.deepEqual([probes, reads, runs.length], [12, 1, 0]);
  disk.set(d.path, "other"); // Simulate an external write with the same timestamp.
  await advance();
  assert.deepEqual([reads, d.state.text], [2, "other"]);
  oid = "new";
  await advance();
  assert.deepEqual(runs, [["git", "cat-file", "blob", "new"]]);
  assert.equal(reads, 2);
  key = "v2";
  disk.set(d.path, "third");
  await advance();
  assert.deepEqual([reads, d.state.text], [3, "third"]);
  ed.look(d, cx); // Explicit focus ignores the cached stamp.
  await settle();
  assert.equal(reads, 4);
  disk.delete(d.path);
  key = null;
  await advance();
  assert.equal(d.notice, "gone");
});

test("failed file checks fall back to a conflict-safe read and stale probes cannot cross renames", async () => {
  const pending = Promise.withResolvers();
  let reads = 0, delayed = true;
  const { ed, cx, open, disk, settle } = editor({
    app: () => ({ visible: true, active: true }),
    previews: { binary: () => false, async stamp() { if (delayed) return pending.promise; throw Error("offline"); } },
    async readTextFile(path) { reads++; return disk.get(path); },
  });
  const d = open("/one");
  ed.pollText(d, cx);
  d.path = "/two";
  pending.resolve({ key: "old" });
  await settle();
  assert.equal(reads, 0);
  assert.equal(d.info, undefined);
  delayed = false;
  disk.set("/two", "external");
  ed.pollText(d, cx);
  d.state.text = "typing";
  await settle();
  assert.deepEqual([reads, d.notice, d.disk, d.text], [1, "changed", "external", "typing"]);
});

test("WSL text checks pass special paths as data and identify tracked and untracked files",
  { skip: process.platform === "win32" }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "loopy text-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "a $value'\nfile.py");
    await writeFile(path, "start");
    const run = (cmd, args, cwd = dir) => spawnSync(cmd, args, { cwd, encoding: "utf8" });
    assert.equal(run("git", ["init", "-q"]).status, 0);
    const { textCheck } = functionsFrom(new URL("../mods/file-editor/preview.js", import.meta.url), {
      exec: async (cmd, args, { cwd }) => {
        assert.ok(!args[1].includes(path));
        const r = run(cmd, args, cwd);
        return { code: r.status, stdout: r.stdout };
      },
    }, ["textCheck"]);
    const initial = await textCheck(path);
    assert.equal(initial.info.size, 5);
    assert.equal(initial.oid, null);
    assert.equal(run("git", ["add", "--", path]).status, 0);
    assert.equal(run("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=t@example.org",
      "commit", "-qm", "initial"]).status, 0);
    const saved = await textCheck(path);
    assert.equal(saved.oid, run("git", ["hash-object", path]).stdout.trim());
    await writeFile(path, "updated");
    const next = await textCheck(path);
    assert.equal(next.oid, saved.oid);
    assert.notEqual(next.info.key, saved.info.key);
  });

test("no toolbar Save button, and the save command flushes once without waiting", async () => {
  const { ed, cx, open, type, tick, settle, writes } = editor();
  const d = open("one");
  ed.button = (_t, _id, label) => label;
  type(d, "new");
  assert.deepEqual(Array.from(ed.acts({}, d.side, d)), []);
  ed.command("save", cx);
  await settle();
  assert.equal(writes.length, 1);
  type(d, "newer");
  type(d, "new");
  tick(2000);
  await settle();
  assert.equal(writes.length, 1);
  assert.equal(d.dirty, false);
});

test("Files gets a bounded history of successful writes, including explicit recreation", async () => {
  const saves = Array.from({ length: 64 }, (_, i) => ({ path: String(i) }));
  const { ed, cx, open, disk, type, tick, settle } = editor({ [SAVES]: saves, Date: { now: () => 1234 } });
  const d = open("/repo/one");
  ed.save(d, cx);
  type(d, "changed");
  disk.delete(d.path);
  tick(1000);
  await settle();
  assert.equal(d.notice, "gone");
  assert.equal(saves[0].path, "0");
  ed.save(d, cx);
  await settle();
  assert.equal(saves.length, 64);
  assert.equal(saves[0].path, "1");
  assert.deepEqual({ ...saves.at(-1) }, { path: d.path, on: null, at: 1234, created: true });
});

test("undo during a slow remote write waits for its result and uses the updated base", async () => {
  const first = Promise.withResolvers(), sent = [], saves = [];
  const { open, type, tick, settle } = editor({
    [SAVES]: saves,
    remote: { async write(...args) { sent.push(args); if (sent.length === 1) await first.promise; } },
  });
  const d = open("one", { on: "remote" });
  type(d, "pending");
  tick(1000);
  type(d, "start");
  tick(1200);
  assert.equal(sent.length, 1);
  assert.ok(d.saving && d.dirty);
  assert.equal(saves.length, 0);
  first.resolve();
  await settle();
  assert.deepEqual(sent, [["one", "remote", "pending", "start"], ["one", "remote", "start", "pending"]]);
  assert.deepEqual(saves.map(s => [s.path, s.on]), [["one", "remote"], ["one", "remote"]]);
  assert.ok(!d.saving && !d.dirty);
});

test("a changed or deleted file blocks subsequent automatic writes and retains the draft", async () => {
  for (const external of ["elsewhere", null]) {
    const { open, type, tick, settle, writes, disk, stored } = editor();
    const d = open("one");
    type(d, "mine");
    disk.set("one", external);
    tick(1000);
    await settle();
    assert.equal(d.notice, external === null ? "gone" : "changed");
    type(d, "still mine");
    tick(2000);
    await settle();
    assert.equal(stored()[0].draft, "still mine");
    assert.equal(writes.length, 1);
    assert.equal(disk.get("one"), external);
  }
});

test("closing a tab flushes even a native edit whose change event is still queued", async () => {
  const { ed, cx, open, tick, settle, writes } = editor();
  const d = open("one");
  d.state.text = "last key";
  ed.tabAction("close", d, cx);
  assert.equal(d.state.released, undefined);
  await settle();
  assert.equal(d.state.released, true);
  assert.equal(ed.docs.length, 0);
  tick(1500);
  await settle();
  assert.deepEqual(writes, [["one", "last key", "start"]]);
});

test("a late native edit keeps a closing tab and its draft alive until the new text is saved", async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers(), writes = [];
  const { ed, cx, open, type, settle, stored } = editor({
    async writeTextFile(path, text, base) {
      writes.push([path, text, base]);
      await (writes.length === 1 ? first : second).promise;
    },
  });
  const d = open("one");
  type(d, "first");
  ed.tabAction("close", d, cx);
  d.state.text = "first + last key";
  assert.equal(writes.length, 1);
  first.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ed.doc(), d);
  assert.equal(stored()[0].draft, d.state.text);
  assert.deepEqual(writes, [["one", "first", "start"], ["one", "first + last key", "first"]]);
  ed.changed(d, cx); // The native change callback finally arrives.
  second.resolve();
  await settle();
  assert.equal(writes.length, 2);
  assert.equal(d.state.released, true);
  assert.deepEqual(stored(), []);
});

test("close all rechecks each finished write and keeps a late remote edit on conflict", async () => {
  const gate = Promise.withResolvers(), sent = [];
  const { ed, cx, open, type, tick, settle, stored, disk } = editor({
    async writeTextFile() { await gate.promise; },
    remote: { async write(...args) {
      sent.push(args);
      if (sent.length > 1) throw Error("stale");
      await gate.promise;
    } },
  });
  const local = open("local"), remote = open("remote", { on: "server" });
  type(local, "local edit");
  type(remote, "remote edit");
  tick(1000); // Both autosaves are already running when close is requested.
  ed.tabAction("close-all", remote, cx);
  remote.state.text = "undo + edit";
  disk.set(remote.path, "external change");
  gate.resolve();
  await settle();
  assert.equal(local.state.released, true);
  assert.equal(ed.doc(), remote);
  assert.equal(remote.notice, "changed");
  assert.equal(remote.disk, "external change");
  assert.equal(stored()[0].draft, "undo + edit");
  assert.deepEqual(sent[1], ["remote", "server", "undo + edit", "remote edit"]);
  tick(1500);
  await settle();
  assert.equal(sent.length, 2);
});

test("a failed save leaves the tab open and offers a manual retry", async () => {
  const saves = [];
  const { ed, cx, open, type, settle, notices, stored } = editor({
    [SAVES]: saves,
    writeTextFile: async () => { throw Error("no space left"); },
  });
  const d = open("one");
  type(d, "unsaved");
  ed.tabAction("close", d, cx);
  await settle();
  assert.equal(ed.doc(), d);
  assert.ok(d.dirty && !d.saving);
  assert.equal(stored()[0].draft, "unsaved");
  assert.equal(notices[0].level, "error");
  assert.equal(saves.length, 0);
});

test("pane shutdown flushes only new edits and leaves recovered drafts and read-only files alone", async () => {
  const { ed, open, type, tick, settle, writes, stored } = editor();
  open("old", { dirty: true, text: "recovered" });
  type(open("locked", { readonly: "Read-only" }), "truncated");
  type(open("edit"), "fresh");
  await ed.close();
  tick(1500);
  await settle();
  assert.deepEqual(writes, [["edit", "fresh", "start"]]);
  assert.equal(stored()[0].draft, "recovered");
});

test("shutdown samples every editor before the last native callbacks and cancels stale timers", async () => {
  const { ed, open, type, tick, settle, writes, stored } = editor();
  const a = open("one"), b = open("two"), c = open("three");
  type(a, "incomplete");
  type(c, "undo me");
  tick(999);
  a.state.text = "最后一行🙂";
  b.state.text = "";
  c.state.text = "start";
  await ed.close();
  tick(2000);
  await settle();
  assert.deepEqual(writes, [["one", "最后一行🙂", "start"], ["two", "", "start"]]);
  assert.equal(stored()[2].draft, undefined);
});

async function diskProfile(t) {
  const dir = await mkdtemp(join(tmpdir(), "loopy-drafts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const backup = join(dir, "storage.json");
  let snapshot;
  const host = {
    localStorage: {
      setItem(_, data) { snapshot = data; },
      flush() { return writeFile(backup, snapshot); },
    },
    readTextFile: path => readFile(path, "utf8"),
    async writeTextFile(path, text, base) {
      if (await readFile(path, "utf8") !== base) throw Error("stale");
      await writeFile(path, text);
    },
  };
  return { dir, backup, host };
}

test("shutdown persists the last edit before returning, including a conflict on disk", async t => {
  const { dir, backup, host } = await diskProfile(t);
  const normal = join(dir, "正常.txt"), other = join(dir, "other.txt");
  await writeFile(normal, "start");
  await writeFile(other, "agent");
  const saves = [];
  const { ed, open } = editor({ ...host, [SAVES]: saves });
  open(normal).state.text = "saved";
  open(other).state.text = "local draft";
  await ed.close();
  assert.equal(await readFile(normal, "utf8"), "saved");
  assert.equal(await readFile(other, "utf8"), "agent");
  assert.deepEqual(saves.map(s => [s.path, s.on, s.created]), [[normal, null, false]]);

  const kept = await readFile(backup, "utf8");
  const next = editor({ ...host, localStorage: { getItem: () => kept } });
  next.ed.restore(next.cx);
  await next.settle();
  const [clean, conflict] = next.ed.docs;
  assert.equal(clean.state.value(), "saved");
  assert.ok(!clean.dirty && !clean.notice);
  assert.equal(conflict.state.value(), "local draft");
  assert.equal(conflict.notice, "changed");
  assert.equal(conflict.disk, "agent");
  assert.ok(conflict.dirty);
});

test("a last edit matching an outdated conflict snapshot survives shutdown and reload", async t => {
  const { dir, backup, host } = await diskProfile(t);
  const file = join(dir, "feature.txt");
  await writeFile(file, "start");
  const { ed, open, type, tick, settle } = editor(host);
  const d = open(file);
  type(d, "feature");
  await writeFile(file, "v2");
  tick(1000);
  await settle();
  assert.equal(d.notice, "changed");
  assert.equal(d.disk, "v2");
  await writeFile(file, "v3");
  d.state.text = "v2";
  await ed.close();
  assert.equal(await readFile(file, "utf8"), "v3");
  const kept = await readFile(backup, "utf8");
  assert.equal(JSON.parse(kept).open[0].draft, "v2");
  const next = editor({ ...host, localStorage: { getItem: () => kept } });
  next.ed.restore(next.cx);
  await next.settle();
  const restored = next.ed.doc();
  assert.equal(restored.state.value(), "v2");
  assert.equal(restored.disk, "v3");
  assert.equal(restored.notice, "changed");
  assert.ok(restored.dirty);
});

test("an unresolved conflict stays dirty and explicit overwrite rechecks the expected version", async () => {
  const { ed, cx, open, type, tick, disk, settle, stored, writes } = editor();
  const d = open("one");
  type(d, "feature");
  disk.set(d.path, "v2");
  tick(1000);
  await settle();
  disk.set(d.path, "v3");
  type(d, "v2");
  tick(1000);
  await settle();
  assert.ok(d.dirty);
  assert.equal(stored()[0].draft, "v2");
  assert.equal(writes.length, 1);
  ed.save(d, cx, true);
  await settle();
  assert.equal(disk.get(d.path), "v3");
  assert.equal(d.disk, "v3");
  assert.equal(d.notice, "changed");
  assert.equal(stored()[0].draft, "v2");
  ed.save(d, cx, true);
  await settle();
  assert.equal(disk.get(d.path), "v2");
  assert.ok(!d.notice && !d.dirty);
});

test("shutdown during a write queues the last edit without starting a competing writer", async () => {
  const gate = Promise.withResolvers(), writes = [];
  const { ed, open, type, tick, settle, stored } = editor({
    async writeTextFile(_path, text, base) {
      writes.push([text, base]);
      if (writes.length === 1) await gate.promise;
    },
  });
  const d = open("one");
  type(d, "pending");
  tick(1000);
  d.state.text = "last";
  const closing = ed.close();
  assert.equal(stored()[0].draft, "last");
  assert.equal(writes.length, 1);
  gate.resolve();
  await closing;
  await settle();
  assert.deepEqual(writes, [["pending", "start"], ["last", "pending"]]);
});

test("an undo to the old base survives quit if only the earlier write reached disk", async () => {
  const { ed, open, type, tick, stored } = editor({
    // The host dropped the callback for a write that did reach disk.
    writeTextFile: () => new Promise(() => {}),
  });
  const d = open("one");
  type(d, "pending");
  tick(1000);
  d.state.text = "start";
  await ed.close();
  assert.equal(stored()[0].draft, "start");
  const next = editor({ readTextFile: async () => "pending" });
  next.ed.load(stored()[0], next.cx, false);
  next.ed.store();
  assert.equal(next.stored()[0].draft, "start");
  await next.settle();
  assert.equal(next.ed.doc().notice, "changed");
  assert.ok(next.ed.doc().dirty);
  next.ed.store();
  assert.equal(next.stored()[0].draft, "start");
});

test("a file refresh cannot overwrite native input awaiting its change event", async () => {
  const { ed, cx, open, disk, settle, stored, writes } = editor();
  const d = open("one");
  disk.set(d.path, "agent");
  ed.look(d, cx);
  d.state.text = "mine";
  await settle();
  assert.equal(d.notice, "changed");
  await ed.close();
  assert.equal(stored()[0].draft, "mine");
  assert.equal(writes.length, 0);
});

test("undoing local edits after a conflict still keeps a draft when disk differs", async () => {
  const { ed, open, type, tick, disk, settle, stored } = editor();
  const d = open("one");
  type(d, "mine");
  disk.set(d.path, "agent");
  tick(1000);
  await settle();
  assert.equal(d.notice, "changed");
  d.state.text = "start";
  await ed.close();
  assert.equal(stored()[0].draft, "start");
  assert.equal(disk.get(d.path), "agent");
});

test("a failed storage flush still allows a single final save of each readable tab", async () => {
  const { ed, open, writes } = editor({
    localStorage: { setItem() {}, async flush() { throw Error("unavailable"); } },
  });
  open("released").state.value = () => { throw Error("released"); };
  open("active").state.text = "new";
  await ed.close();
  await ed.close();
  assert.deepEqual(writes, [["active", "new", "start"]]);
});

test("quit keeps an unconfirmed CSV cell in recovery only", async () => {
  const { ed, open, writes, stored } = editor({
    previews: {
      discard() {},
      csvEdit: (_text, _row, _cell, _column, _separator, insert) => ({ range: { start: 0, end: 5 }, insert }),
    },
  });
  const d = open("table.csv", { kind: "csv" });
  d.csvEdit = { initial: "start", text: d.text, state: { value: () => "unfinished" } };
  await ed.close();
  assert.equal(stored()[0].draft, "unfinished");
  assert.equal(writes.length, 0);
});

test("a stale background read cannot replace a more recent save", async () => {
  const read = Promise.withResolvers();
  const { ed, cx, open, type, tick, settle } = editor({ readTextFile: () => read.promise });
  const d = open("one");
  let replaced = false;
  ed.take = () => { replaced = true; };
  ed.look(d, cx);
  type(d, "new");
  tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.base, "new");
  read.resolve("start");
  await settle();
  assert.equal(replaced, false);
  assert.ok(!d.notice);
});

test("autosaving an applied CSV change leaves the next cell open for cancellation", async () => {
  const { open, type, tick, settle, writes } = editor();
  const d = open("table.csv", { kind: "csv" });
  type(d, "1,2");
  const cell = d.csvEdit = { changed: true, initial: "2", state: { value: () => "3" } };
  tick(1000);
  await settle();
  assert.deepEqual(writes, [["table.csv", "1,2", "start"]]);
  assert.equal(d.csvEdit, cell);
});

test("Herdr's mod check cannot write through the timer, save command or shutdown", async () => {
  const { ed, cx, open, type, tick, settle, writes } = editor({ checking: () => true });
  type(open("one"), "check");
  tick(1200);
  ed.command("save", cx);
  await ed.close();
  await settle();
  assert.equal(writes.length, 0);
});
