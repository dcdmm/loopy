import test from "node:test";
import assert from "node:assert/strict";
import { events, view } from "./mod-view.mjs";

// Use the real refresh/keyboard lifecycle. A slow copy starts with an older
// screenshot in place. Nothing in these tests accesses the system clipboard.
function fixture() {
  let root = "/A", data = { imageName: "image.png", paths: [] }, release;
  const { cx, settle } = events();
  const writes = [], reads = [], copies = [], notices = [];
  const pending = new Promise(resolve => { release = resolve; });
  const ops = {
    canShare: on => !on, parent: () => "", base: p => p.split("/").at(-1), filesApp: () => "Explorer",
    cutStamps: async () => ["identity"],
    async perform(r) {
      if (r.op === "add") { copies.push([r.source, r.root]); return { name: "file" }; }
      assert.equal(r.op, "clip");
      writes.push([r.root, r.cut]);
      if (!await pending) return { error: "busy" };
      data = { paths: [r.root + "/" + r.paths[0]], cutToken: r.cut ? "987" : undefined };
      return { cutToken: data.cutToken };
    },
    async clipboardFiles(r) { reads.push([r.root, data.imageName]); return data; },
  };
  const p = view(new URL("../mods/file-explorer/main.js", import.meta.url), {
    ops, notify: n => notices.push(n), shared: () => null, checking: () => true,
    currentExcludes: () => ({ matches: () => false }), window: () => ({ platform: "windows" }),
    spaces: () => [{ id: root, folder: root, active: true }], focused: () => null, panes: () => [],
  });
  Object.assign(p, { saved: new Map(), turn: 0, shows: () => false,
    handle: { is_focused: () => true, focus() {} }, refreshImported() {} });
  function select(next, render = true) {
    root = next;
    if (!render) return;
    p.refresh(cx);
    p.cursor = "file";
    p.tree = ["file"];
    p.entries.set("", [{ name: "file", dir: false }]);
  }
  select("/A");
  const key = key => p.treeKey({ key, modifiers: { control: true } }, { ...cx, stop_propagation() {} });
  return { p, ops, key, select, writes, reads, copies, notices, release, settle };
}

test("the next project's paste waits for Copy, and a Cut in flight degrades to a copy", async () => {
  for (const mode of ["copy", "cut-preflight", "cut-writing"]) {
    const f = fixture();
    f.key(mode === "copy" ? "c" : "x");
    if (mode === "cut-writing") await new Promise(resolve => setImmediate(resolve));
    f.select("/B");
    f.key("v");
    assert.deepEqual(f.reads, []);
    f.release(true);
    await f.settle();
    assert.equal(f.p.cut, null);
    assert.deepEqual(f.writes, [["/A", mode === "cut-writing"]]);
    assert.deepEqual(f.reads, [["/B", undefined]]);
    assert.deepEqual(f.copies, [["/A/file", "/B"]]);
    assert.deepEqual(f.notices.map(n => n.body), ["to B"]);
  }
});

test("failed cross-project copies and abandoned destinations never read the preceding screenshot", async () => {
  for (const failed of [true, false]) {
    const f = fixture();
    f.key("c");
    f.select("/B");
    f.key("v");
    if (!failed) f.select("/C");
    f.release(!failed);
    await f.settle();
    assert.deepEqual(f.reads, []);
    assert.equal(f.p.writing, null);
    if (failed) assert.equal(f.notices.at(-1).level, "error");
  }
});

test("a newer copy in the new project takes precedence over a pending write", async () => {
  const f = fixture();
  f.key("c");
  f.select("/B");
  f.key("c");
  f.key("v");
  assert.equal(f.writes.length, 1);
  f.release(true);
  await f.settle();
  assert.deepEqual(f.writes, [["/A", false], ["/B", false]]);
  assert.deepEqual(f.copies, [["/B/file", "/B"]]);
});

test("live project changes before the next render block clipboard reads and image authorization", async () => {
  for (const during of [false, true]) {
    const f = fixture();
    let allowed, called = 0;
    f.ops.clipboardFiles = async (r, current) => {
      called++;
      f.select("/B", false);
      allowed = current();
      return { paths: ["/A/stale"] };
    };
    if (!during) f.select("/B", false);
    f.key("v");
    await f.settle();
    assert.equal(f.p.root, "/A"); // No render yet.
    assert.equal(called, Number(during));
    if (during) assert.equal(allowed, false);
    assert.deepEqual(f.copies, []);
    assert.equal(f.p.changing, false);
  }
});
