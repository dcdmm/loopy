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
    readClipboard(name, target, current) { calls.push(["read", name]); return read ? read(target, current) : { paths: ["/mnt/c/in/A", "/home/u/B"] }; },
  };
  const root = wsl ? "/home/u/project" : "C:/src";
  const batches = [];
  function copyInto(source, to) {
    calls.push(["copy", source, to]);
    return copy ? copy(source) : { name: source.split("/").at(-1) };
  }
  const ops = functionsFrom(src("ops"), {
    window, settings: () => ({ wsl }), wslFiles,
    copyInto,
    copyManyInto(sources, to) {
      batches.push(sources.length);
      return sources.map(source => copyInto(source, to));
    },
    exec(name, args) { calls.push([name, ...args]); return { code: 0, stdout: "true" }; },
    sh(args) { calls.push(["shell", ...args.slice(3)]); return { code: 0, stdout: args[5] }; },
  }, ["perform", "base", "parent", "under", "slashes", "within", "canShare", "canTrash", "canShiftDelete", "wsl",
      "clipboardFiles", "filesApp", "trashName", "importSources", "addBatch", "join"]);
  const selection = functionsFrom(src("selection"), ops, ["ordered", "outermost", "steps"]);
  const p = view(src("main"), { window, ops, ...selection, pickFiles, notify: n => toasts.push(n),
    spaces: () => [{ active: true, folder: root, machine: on }], focused: () => null, panes: () => [] });
  const { rows } = functionsFrom(src("menu"), { window, ops, external: { choices: () => [] } }, ["rows"]);
  Object.assign(p, {
    root, on, context: { key: JSON.stringify({ cwd: root, on }) },
    tree: ["a", "a/x", "b"], selection: new Set(), cursor: "a", turn: 0,
    entry: path => ({ dir: path === "a" }), folders: new Set(), handle: { is_focused: () => true }, refresh() {},
  });
  ops.request = request => p.act(request, cx);
  const menu = args => rows({ root, on, ...args });
  const key = (key, modifiers) => {
    let stopped = false;
    p.treeKey({ key, modifiers: { control: true, ...modifiers } }, { ...cx, stop_propagation() { stopped = true; } });
    return stopped;
  };
  return { p, root, ops, wslFiles, calls, toasts, batches, cx, settle, key, menu };
}

test("multi-file clipboard imports use a batch on native Windows and WSL", async () => {
  for (const wsl of [null, distro]) {
    const from = wsl ? "/mnt/c/src/" : "C:\\src\\";
    const f = panel({ wsl, read: () => ({ paths: [from + "a", from + "b"] }) });
    f.key("v");
    await f.settle();
    assert.deepEqual(f.batches, [2]);
    assert.equal(f.toasts.at(-1).title, "Copied 2 items");
  }
});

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

test("WSL menu Copy and Ctrl+V paste beside a file, including partial failures", async () => {
  const { p, key, menu, calls, toasts, root, settle } = panel({ copy: source => source.endsWith("A") ? { error: "exists" } : { name: "B" } });
  const rows = menu({ path: "a/x", dir: false });
  rows.find(r => r.label === "Copy").act();
  await settle();
  assert.deepEqual(calls.shift(), ["write", root + "/a/x", distro]);
  p.cursor = "a/x";
  assert.ok(key("v"));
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

test("screenshot paste targets the displayed, selected or containing directory on Windows and WSL", async () => {
  for (const wsl of [null, distro]) {
    for (const [cursor, to] of [["", ""], ["a", "a"], ["a/x", "a"]]) {
      const { p, root, key, calls, settle, toasts } = panel({ wsl, read(target, current) {
        calls.push(["save", target, current()]);
        return { paths: [], imageName: "image-1.png" };
      } });
      p.cursor = cursor;
      p.context.exclude = { matches: () => false };
      p.entries = new Map([[to, []]]);
      const refresh = [];
      p.refresh = (_, force) => refresh.push(force);
      p.cut = { token: "50" };
      assert.ok(key("v"));
      await settle();
      assert.deepEqual(calls.at(-1), ["save", to ? root + "/" + to : root, true]);
      assert.equal(p.cut, null);
      assert.equal(p.entries.get(to)[0].name, "image-1.png");
      assert.equal(p.entries.get(to)[0].dir, false);
      assert.equal(p.folders.has("a"), Boolean(to));
      assert.deepEqual(refresh, [true]);
      assert.equal(p.changing, false);
      assert.deepEqual(toasts, []);
    }
  }
});

test("a delayed screenshot cannot start a write after switching projects", async () => {
  let finish;
  const { p, key, calls, settle } = panel({ read: (_, current) => new Promise(resolve => {
    finish = () => {
      if (current()) calls.push(["unexpected write"]);
      resolve({ error: "cancelled" });
    };
  }) });
  key("v");
  p.context = {};
  finish();
  await settle();
  assert.deepEqual(calls, [["read", distro]]);
  assert.equal(p.changing, false);
});

test("a failed image paste keeps undo available and does not create a phantom entry", async () => {
  const { p, key, settle, toasts } = panel({ read: () => ({ error: "clipboard changed" }) });
  const undo = p.last = { op: "restore" };
  key("v");
  await settle();
  assert.equal(p.last, undo);
  assert.equal(p.changing, false);
  assert.equal(p.folders.size, 0);
  assert.equal(toasts.at(-1).body, "clipboard changed");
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

test("File Explorer drops and Add Files translate the same batch once before copying to a WSL folder", async () => {
  const sources = ["C:/量表.xlsx", "//wsl$/Ubuntu-22.04/home/me/pics"];
  for (const pick of [false, true]) {
    const { p, root, menu, calls, wslFiles, cx, settle } = panel({ pickFiles: () => sources });
    wslFiles.guestPaths = (paths, name, allowGuest) => {
      calls.push(["translate", ...paths, name, allowGuest]);
      return { paths: ["/mnt/c/量表.xlsx", "/home/me/pics"] };
    };
    if (pick) menu({ path: "a", dir: true }).find(r => r.label === "Add Files…").act();
    else {
      p.drag = p.over = {};
      p.dropped(sources, "a", cx);
      assert.equal(p.drag, null);
      assert.equal(p.over, null);
    }
    await settle();
    assert.deepEqual(calls, [
      ["translate", ...sources, distro, true], ["copy", "/mnt/c/量表.xlsx", root + "/a"], ["copy", "/home/me/pics", root + "/a"],
    ]);
    assert.ok(p.folders.has("a"));
    assert.equal(p.changing, false);
  }
});

test("cancelled pickers and unsupported drops preserve undo and copy nothing", async () => {
  const { p, menu, wslFiles, calls, cx, settle, toasts } = panel({ pickFiles: () => null });
  const undo = p.last = { op: "restore" };
  wslFiles.guestPaths = () => ({ error: "wrong distribution" });
  menu({}).find(r => r.label === "Add Files…").act();
  await settle();
  assert.equal(toasts.length, 0);
  p.dropped(["//wsl$/Debian/home/user/file"], "", cx);
  await settle();
  assert.equal(toasts.at(-1).body, "wrong distribution");
  assert.equal(p.last, undo);
  assert.equal(p.changing, false);
  assert.deepEqual(calls, []);
});

test("native drops keep drive paths, remote drops never start a local transfer", async () => {
  const local = panel({ wsl: null });
  local.p.dropped(["D:\\folder\\item"], "", local.cx);
  await local.settle();
  assert.deepEqual(local.calls[0].slice(0, 3), ["shell", "D:/folder/item", local.root]);
  const remote = panel({ on: "remote" });
  remote.p.dropped(["D:\\item"], "", remote.cx);
  await remote.settle();
  assert.equal(remote.calls.length, 0);
  assert.equal(remote.toasts.at(-1).title, "Only local folders can receive files");
});
