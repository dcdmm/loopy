// Real moves inside a unique temp folder. File clipboard calls are replaced
// at the JS boundary and the only allowed executable programs are git and sh.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events, functionsFrom, view } from "./mod-view.mjs";

const src = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const platform = process.platform;
const supported = { skip: !["win32", "linux"].includes(platform) };
const note = "it's 中文 [1].txt";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "loopy-cut-")).replaceAll("\\", "/");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = name => join(root, name);
  for (const path of ["src", "dest"]) mkdirSync(file(path));
  writeFileSync(file("src/child"), "child");
  writeFileSync(file(note), "note");
  const host = {
    window: () => ({ platform: "windows" }), settings: () => ({ wsl: platform !== "win32" && "Ubuntu" }),
    exec(cmd, args) {
      if (cmd !== "sh" && cmd !== "git" && !cmd.endsWith("/sh.exe")) throw Error("Unexpected tool: " + cmd);
      const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 10000 });
      if (r.status === null) throw r.error ?? Error("Shell stopped");
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    },
  };
  const { sh } = functionsFrom(src("sh"), { ...host }, ["sh"]);
  const ops = functionsFrom(src("ops"), { ...host, sh }, ["base", "under", "parent", "join", "within", "slashes",
    "perform", "cutStamps", "canShare", "canTrash", "canShiftDelete", "filesApp", "trashName"]);
  const selection = functionsFrom(src("selection"), { ...ops }, ["plan", "steps", "undoOf", "ordered", "outermost", "names"]);
  const { cx, settle } = events();
  const clipboard = {}, copies = [], moved = [], toasts = [];
  const perform = ops.perform;
  ops.perform = async r => {
    if (r.op === "clip") {
      clipboard.paths = r.paths.map(p => file(p));
      clipboard.cutToken = r.cut ? "4321" : undefined;
      return { cutToken: clipboard.cutToken };
    }
    if (r.op === "add") { copies.push(r.source); return { name: "copy" }; }
    if (r.op !== "move") throw Error("unexpected operation");
    return perform(r);
  };
  ops.clipboardFiles = async () => clipboard;
  const panel = view(src("main"), {
    spaces: () => [{ active: true, folder: root }], focused: () => null, panes: () => [],
    ...host, ...selection, ops, notify: t => toasts.push(t), keys: () => [],
    setShared: (k, value) => moved.push(value.moves),
  });
  Object.assign(panel, {
    root, on: null, handle: { is_focused: () => true, focus() {} }, refresh() {}, turn: 0,
    context: { key: JSON.stringify({ cwd: root, on: null }), exclude: { matches: () => false } },
    tree: ["src", "src/child", "dest", note], cursor: note, folders: new Set(), selection: new Set(),
    entries: new Map([["", [{ name: "src", dir: true }, { name: "dest", dir: true }, { name: note }]]]),
  });
  const key = (key, modifiers = { control: true }) => {
    let stopped = false;
    panel.treeKey({ key, modifiers }, { ...cx, stop_propagation: () => { stopped = true; } });
    return stopped;
  };
  ops.request = r => panel.act(r, cx);
  const { rows } = functionsFrom(src("menu"), { window: host.window, ops, external: { choices: () => [] } }, ["rows"]);
  const menu = args => rows({ root, ...args }).filter(r => r.act);
  return { root, file, panel, menu, cx, settle, clipboard, copies, moved, toasts, key, ops };
}

test("Cut followed immediately by Paste moves outer selections and updates the editor with one undo", supported, async t => {
  const { panel, file, cx, settle, key, clipboard, moved, copies, toasts } = fixture(t);
  panel.selection = new Set([note, "src", "src/child"]);
  assert.ok(key("x"));
  assert.ok(panel.cut.marked.has(note));
  panel.selection.clear();
  panel.cursor = "dest";
  assert.ok(key("v"));
  await settle();
  assert.deepEqual(Array.from(clipboard.paths ?? []), [file("src"), file(note)], JSON.stringify(toasts));
  assert.equal(copies.length, 0);
  assert.equal(moved[0]?.length, 2, JSON.stringify(toasts));
  assert.ok(panel.folders.has("dest"));
  assert.equal(panel.cut, null);
  assert.equal(readFileSync(file("dest/src/child"), "utf8"), "child");
  assert.equal(readFileSync(file("dest/" + note), "utf8"), "note");
  assert.ok(!existsSync(file(note)));
  panel.undo(cx);
  await settle();
  assert.equal(moved.length, 2);
  assert.equal(readFileSync(file("src/child"), "utf8"), "child");
  assert.equal(readFileSync(file(note), "utf8"), "note");
});

test("clicking blank space keeps a queued cut and Ctrl+V moves to the displayed folder", supported, async t => {
  const { panel, key, cx, settle, file, copies } = fixture(t);
  panel.cursor = "src/child";
  assert.ok(key("x"));
  panel.pressBackground(cx);
  assert.ok(key("v"));
  await settle();
  assert.equal(readFileSync(file("child"), "utf8"), "child");
  assert.ok(!existsSync(file("src/child")));
  assert.equal(copies.length, 0);
  panel.undo(cx);
  await settle();
  assert.equal(readFileSync(file("src/child"), "utf8"), "child");
});

test("a quick copy supersedes the cut before the queued paste", supported, async t => {
  const { panel, key, settle, file, moved, copies } = fixture(t);
  key("x");
  panel.cursor = "src";
  key("c");
  panel.cursor = "dest";
  key("v");
  await settle();
  assert.equal(moved.length, 0);
  assert.ok(existsSync(file(note)));
  assert.deepEqual(copies, [file("src")]);
});

test("Escape cancels a queued cut and Copy Path supersedes a pending cut", supported, async t => {
  const { panel, key, menu, ops, file, clipboard, settle } = fixture(t);
  key("x");
  panel.cursor = "src";
  key("x");
  panel.cursor = "dest";
  key("v");
  assert.ok(key("escape", {}));
  await settle();
  assert.equal(clipboard.paths, undefined);
  assert.ok(existsSync(file("src/child")));
  let text;
  ops.copyPaths = (_, root, paths) => { text = paths[0]; };
  key("x");
  menu({ path: note, transfer: true }).find(r => r.label === "Copy Path").act();
  await settle();
  assert.equal(text, note);
  assert.equal(panel.cut, null);
  assert.equal(clipboard.paths, undefined);
});

test("menu Cut rejects a collision on disk for the whole batch and retains intent for retry", supported, async t => {
  const { panel, menu, key, file, settle, toasts } = fixture(t);
  const items = menu({ paths: ["src", "src/child", note], selection: [{ path: "src", dir: true }, { path: note }] });
  assert.deepEqual(Array.from(items, r => r.label), ["Cut", "Copy", "Copy Path", "Copy Relative Path", "Add to Agent…", "Delete"]);
  const undo = panel.last = { from: "earlier" };
  items[0].act();
  await settle();
  assert.equal(panel.last, undo);
  writeFileSync(file("dest/" + note), "keep");
  panel.cursor = "dest";
  assert.ok(key("v"));
  await settle();
  assert.match(toasts.at(-1).body, /already exists/);
  assert.ok(existsSync(file("src/child")));
  assert.equal(readFileSync(file("dest/" + note), "utf8"), "keep");
  assert.ok(panel.cut);
  assert.equal(panel.last, undo);
});

test("a changed file, a new clipboard revision and Escape each prevent the original move", supported, async t => {
  const { key, clipboard, panel, file, settle, copies, moved } = fixture(t);
  for (const why of ["changed", "paths", "revision", "escape", "copy"]) {
    panel.cursor = note;
    key("x");
    await settle();
    if (why === "changed") writeFileSync(file(note), "new data");
    if (why === "paths") clipboard.paths = [file("src")];
    if (why === "revision") clipboard.cutToken = "4322";
    if (why === "escape") assert.ok(key("escape", {}));
    if (why === "copy") { key("c"); await settle(); }
    panel.cursor = "dest";
    key("v");
    await settle();
    assert.ok(existsSync(file(note)));
    assert.equal(panel.cut, null);
  }
  assert.equal(copies.length, 3);
  assert.equal(moved.length, 0);
});

test("Cut cannot cross projects, bypass focus or move a folder into itself", supported, async t => {
  const { key, panel, file, settle, moved, toasts, clipboard } = fixture(t);
  assert.equal(key("x", { control: true, shift: true }), false);
  panel.on = "remote";
  assert.equal(key("x"), false);
  panel.on = null;
  panel.cursor = "src";
  key("x");
  await settle();
  key("v");
  await settle();
  assert.match(toasts.at(-1).body, /itself/);
  assert.ok(existsSync(file("src/child")));
  panel.cursor = "dest";
  key("v");
  panel.context = {};
  await settle();
  assert.equal(moved.length, 0);
  panel.handle.is_focused = () => false;
  assert.equal(key("x"), false);
  assert.deepEqual(Array.from(clipboard.paths), [file("src")]);
});

test("undo refuses to move a replacement file at the destination", supported, async t => {
  const { panel, file, cx, key, settle, toasts } = fixture(t);
  key("x");
  panel.cursor = "dest";
  key("v");
  await settle();
  assert.ok(panel.last?.cutStamp);
  writeFileSync(file("dest/" + note), "different");
  panel.undo(cx);
  await settle();
  assert.ok(!existsSync(file(note)));
  assert.equal(readFileSync(file("dest/" + note), "utf8"), "different");
  assert.match(toasts.at(-1).body, /changed/);
});

test("a target created after preflight is never overwritten, including a directory", supported, async t => {
  const { root, ops, file } = fixture(t);
  const [cutStamp] = await ops.cutStamps(root, [note], ["dest/missing"]);
  for (const to of ["dest", "dest/missing"]) {
    if (to !== "dest") writeFileSync(file(to), "keep");
    const result = await ops.perform({ op: "move", root, from: note, to, cutStamp });
    assert.ok(result.error);
    assert.ok(existsSync(file(note)));
    assert.ok(!existsSync(file("dest/" + note)));
  }
  assert.equal(readFileSync(file("dest/missing"), "utf8"), "keep");
});
