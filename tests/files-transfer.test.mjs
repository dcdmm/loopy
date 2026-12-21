import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";

const src = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const distro = "Ubuntu-22.04";
function panel({ on = null, wsl = distro, read, copy, pickFiles } = {}) {
  const calls = [], toasts = [], { cx, settle } = events();
  const window = () => ({ platform: "windows" });
  const wslFiles = {
    writeClipboard(paths, name) { calls.push(["write", ...paths, name]); return {}; },
    readClipboard(name) { calls.push(["read", name]); return read ? read() : { paths: ["/mnt/c/in/A", "/home/u/B"] }; },
  };
  const root = wsl ? "/home/u/project" : "C:/src";
  const ops = functionsFrom(src("ops"), {
    window, settings: () => ({ wsl }), wslFiles,
    copyInto(source, to) { calls.push(["copy", source, to]); return copy ? copy(source) : { name: source.split("/").at(-1) }; },
    exec(name, args) { calls.push([name, ...args]); return { code: 0, stdout: "true" }; },
    sh(args) { calls.push(["shell", ...args.slice(3)]); return { code: 0, stdout: args[5] }; },
  }, ["perform", "base", "parent", "under", "slashes", "within", "canShare", "canTrash", "wsl",
      "clipboardFiles", "filesApp", "trashName"]);
  const selection = functionsFrom(src("selection"), ops, ["ordered", "outermost", "steps"]);
  const p = view(src("main"), { window, ops, ...selection, pickFiles, notify: n => toasts.push(n) });
  const { rows } = functionsFrom(src("menu"), { ops, external: { choices: () => [] } }, ["rows"]);
  Object.assign(p, {
    root, on, context: {}, tree: ["a", "a/x", "b"], selection: new Set(), cursor: "a", turn: 0,
    entry: path => ({ dir: path === "a" }), folders: new Set(), handle: { is_focused: () => true }, refresh() {},
  });
  ops.request = request => p.act(request, cx);
  const menu = args => rows({ root, on, ...args });
  const key = (key, modifiers) => {
    let stopped = false;
    p.treeKey({ key, modifiers: { control: true, ...modifiers } }, { ...cx, stop_propagation() { stopped = true; } });
    return stopped;
  };
  return { p, root, ops, wslFiles, calls, toasts, cx, settle, key, menu };
}

test("WSL file clipboard shortcut sends only outer items in tree order, then pastes into the focused folder", async () => {
  const { p, root, calls, settle, key, toasts } = panel();
  p.selection = new Set(["b", "a/x", "a"]);
  assert.ok(key("c"));
  await settle();
  assert.deepEqual(calls.shift(), ["write", root + "/a", root + "/b", distro]);
  assert.match(toasts.at(-1).title, /Copied 2 items/);
  p.selection.clear();
  assert.ok(key("v"));
  await settle();
  assert.deepEqual(calls, [["read", distro], ["copy", "/mnt/c/in/A", root + "/a"], ["copy", "/home/u/B", root + "/a"]]);
  assert.ok(p.folders.has("a"));
  assert.equal(p.changing, false);
});

test("WSL context menu sends file objects and pastes beside the clicked file, including partial failures", async () => {
  const { menu, calls, toasts, root, settle } = panel({ copy: source => source.endsWith("A") ? { error: "exists" } : { name: "B" } });
  const rows = menu({ path: "a/x", dir: false });
  rows.find(r => r.label === "Copy").act();
  await settle();
  assert.deepEqual(calls.shift(), ["write", root + "/a/x", distro]);
  rows.find(r => r.label === "Paste in “a”").act();
  await settle();
  assert.equal(calls[1][2], root + "/a");
  assert.equal(toasts.at(-2).title, "Copied “B”");
  assert.equal(toasts.at(-1).body, "exists");
});

test("file shortcuts ignore terminal focus, other modifiers and remote roots without inspecting the clipboard", async () => {
  for (const on of ["ssh", null]) {
    const { p, key, calls, menu, cx, settle } = panel({ on });
    assert.equal(key("c", { shift: true }), false);
    assert.equal(key("v", { alt: true }), false);
    if (!on) p.handle.is_focused = () => false;
    assert.equal(key("c"), false);
    assert.equal(key("v"), false);
    if (on) {
      assert.ok(!menu({ path: "a" }).some(r => r.label === "Copy"));
      p.act({ op: "paste", root: p.root, on, to: "" }, cx);
    }
    await settle();
    assert.deepEqual(calls, []);
  }
});

test("stale clipboard reads and concurrent changes cannot import into a different project", async () => {
  let finish;
  const { p, key, calls, toasts, settle } = panel({ read: () => new Promise(resolve => { finish = resolve; }) });
  key("v");
  key("v");
  assert.equal(toasts.at(-1).title, "Still busy");
  p.context = {};
  finish({ paths: ["/mnt/c/a"] });
  await settle();
  assert.deepEqual(calls, [["read", distro]]);
  assert.equal(p.changing, false);
});

test("empty and failed pastes leave undo available and release the Files lock", async () => {
  for (const reply of [{ paths: [] }, { error: "unavailable" }]) {
    const { p, key, settle, calls } = panel({ read: () => reply });
    const undo = p.last = { op: "restore" };
    key("v");
    await settle();
    assert.equal(p.last, undo);
    assert.equal(p.changing, false);
    assert.equal(calls.length, 1);
  }
});

test("native Windows still uses its own clipboard and file copy", async () => {
  const { p, root, key, calls, settle, ops } = panel({ wsl: null });
  key("c");
  await settle();
  assert.equal(calls[0][0], "powershell.exe");
  assert.match(calls[0].at(-1), /SetFileDropList/);
  assert.equal((await ops.perform({ op: "add", root, source: "C:\\in\\file.txt", to: "" })).name, "file.txt");
  assert.deepEqual(calls[1].slice(0, 3), ["shell", "C:/in/file.txt", root]);
  assert.equal(p.last, undefined);
});
