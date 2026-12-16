import test from "node:test";
import assert from "node:assert/strict";
import { events, view } from "./mod-view.mjs";

const source = new URL("../mods/file-editor/main.js", import.meta.url);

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
    previews: { discard() {}, binary: () => false },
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
  Object.assign(ed, { docs: [], cur: side, sides: [side], found() {}, focus() {}, measure() {}, textStats() {} });
  function open(path, extra = {}) {
    disk.set(path, "start");
    const state = { text: "start", value() { return this.text; }, release() { this.released = true; } };
    const d = { id: path, name: path, path, side, state, text: "start", base: "start", head: null,
      diff: { marks: [] }, temporary: true, saving: false, dirty: false, ...extra };
    ed.docs.push(d);
    side.active = path;
    return d;
  }
  function type(d, text) { d.state.text = text; ed.changed(d, cx); }
  return { ed, cx, tick, settle, disk, writes, notices, open, type, stored: () => stored.open };
}

test("each file saves one second after its last edit, even in a background tab", async () => {
  const { open, type, tick, settle, writes } = editor();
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
  assert.equal(b.dirty, false);
});

test("no toolbar Save button, and the save command flushes once without waiting", async () => {
  const { ed, cx, open, type, tick, settle, writes } = editor();
  const d = open("one");
  ed.button = (_t, _id, label) => label;
  type(d, "new");
  assert.deepEqual(Array.from(ed.acts({}, d.side, d)), ["Wrap", "Find"]);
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

test("undo during a slow remote write waits for its result and uses the updated base", async () => {
  const first = Promise.withResolvers(), sent = [];
  const { open, type, tick, settle } = editor({
    remote: { async write(...args) { sent.push(args); if (sent.length === 1) await first.promise; } },
  });
  const d = open("one", { on: "remote" });
  type(d, "pending");
  tick(1000);
  type(d, "start");
  tick(1200);
  assert.equal(sent.length, 1);
  assert.ok(d.saving && d.dirty);
  first.resolve();
  await settle();
  assert.deepEqual(sent, [["one", "remote", "pending", "start"], ["one", "remote", "start", "pending"]]);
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

test("a failed save leaves the tab open and offers a manual retry", async () => {
  const { ed, cx, open, type, settle, notices, stored } = editor({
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
});

test("pane shutdown flushes only new edits and leaves recovered drafts and read-only files alone", async () => {
  const { ed, open, type, tick, settle, writes } = editor();
  open("old", { dirty: true, text: "recovered" });
  type(open("locked", { readonly: "Read-only" }), "truncated");
  type(open("edit"), "fresh");
  await ed.close();
  tick(1500);
  await settle();
  assert.deepEqual(writes, [["edit", "fresh", "start"]]);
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
