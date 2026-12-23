// Loopy adaptation of Herdr Power Tools tests for the standalone mod directory.
// Several rows selected: how Cmd/Ctrl-click, Shift-click and Shift+↑/↓ select, what a drag of
// several moves (checked before any move), what undo takes back after several, the delete key
// with and without a Trash, the menu of a selection, and the permanent delete's script.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom, view, events } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const plain = value => JSON.parse(JSON.stringify(value));
const paths = () => functionsFrom(source("ops"), {}, ["parent", "base", "join", "within", "under"]);
const PATHS = paths();
const SELECTION = ["toggle", "range", "ordered", "prune", "outermost", "landing", "plan", "steps", "undoOf", "names"];
const sel = functionsFrom(source("selection"), PATHS, SELECTION);
const list = set => Array.from(set);

test("Cmd-click toggles a row, starting from the one clicked before; Shift selects a range in the order drawn", () => {
  const tree = ["a", "a/x", "a/y", "b", "c"];
  let s = sel.toggle(new Set(), "b", "a/x");
  assert.deepEqual(list(s), ["a/x", "b"]);
  s = sel.toggle(s, "a/x", "b");
  assert.deepEqual(list(s), ["b"]);
  assert.deepEqual(list(sel.toggle(s, "b")), []);
  assert.deepEqual(list(sel.range(tree, "c", "a/x")), ["a/x", "a/y", "b", "c"]);
  assert.deepEqual(list(sel.range(tree, "gone", "b")), ["b"]);
  assert.deepEqual(list(sel.range(tree, "a", "gone")), []);
  // In the order drawn, and only what is drawn.
  assert.deepEqual(sel.ordered(tree, new Set(["c", "a", "gone"])), ["a", "c"]);
  const kept = new Set(["a", "b"]);
  assert.equal(sel.prune(kept, tree), kept);
  assert.deepEqual(list(sel.prune(new Set(["a", "gone", "a/x/deeper"]), tree)), ["a"]);
  // A folder stands for what is in it.
  assert.deepEqual(sel.outermost(["a", "a/x", "ab", "b/c", "b"]), ["a", "ab", "b"]);
});

test("a drop of several is checked before anything moves", () => {
  const item = (path, dir = false) => ({ path, name: PATHS.base(path), dir });
  const items = [item("src/a.js"), item("lib", true), item("dest/c.js")];
  // Into one of them, or where all of them are, it can't land.
  assert.equal(sel.landing(items, "lib/deep"), false);
  assert.equal(sel.landing([item("dest/c.js")], "dest"), false);
  assert.equal(sel.landing(items, "dest"), true);
  assert.equal(sel.landing(items, ""), true);
  assert.equal(sel.landing(items, null), false);
  // The one already there stays; the others go.
  assert.deepEqual(plain(sel.plan(items, "dest", [{ name: "c.js" }])), { moves: [{ from: "src/a.js", to: "dest/a.js" }, { from: "lib", to: "dest/lib" }] });
  assert.deepEqual(plain(sel.plan(items, "", undefined)), { moves: [{ from: "src/a.js", to: "a.js" }, { from: "dest/c.js", to: "c.js" }] });
  // Refused whole: a folder into itself, a name taken there, two of one name.
  assert.match(sel.plan(items, "lib", []).error, /into itself/);
  assert.equal(sel.plan(items, "dest", [{ name: "lib" }]).error, "“lib” already exists in dest");
  assert.match(sel.plan([item("x/a.js"), item("y/a.js")], "", []).error, /Two of them are named “a.js”/);
  // Names that differ only in case are one name where the system says so.
  assert.equal(sel.plan([item("x/A.js")], "y", [{ name: "a.js" }], false).moves.length, 1);
  assert.equal(sel.plan([item("x/A.js")], "y", [{ name: "a.js" }], true).error, "“a.js” already exists in y");
  assert.match(sel.plan([item("x/A.js"), item("y/a.js")], "", [], true).error, /Two of them/);
});

test("a request for several is run one item at a time, and taken back as one batch", () => {
  const base = { root: "/p", on: null };
  assert.deepEqual(plain(sel.steps({ ...base, op: "move", dropped: true, moves: [{ from: "a", to: "d/a" }, { from: "b", to: "d/b" }] })),
    [{ ...base, op: "move", dropped: true, from: "a", to: "d/a" }, { ...base, op: "move", dropped: true, from: "b", to: "d/b" }]);
  assert.deepEqual(plain(sel.steps({ ...base, op: "trash", paths: ["a", "b"] })), [{ ...base, op: "trash", from: "a" }, { ...base, op: "trash", from: "b" }]);
  const one = { ...base, op: "trash", from: "a" };
  assert.equal(sel.steps(one)[0], one);
  assert.deepEqual(plain(sel.steps({ op: "batch", steps: [one] })), [one]);
  const reverse = (r, done) => (done.back ? { op: "back", of: r.from } : null);
  const done = [{ step: { from: "a" }, result: { back: true } }, { step: { from: "b" }, result: {} }, { step: { from: "c" }, result: { back: true } }];
  assert.deepEqual(plain(sel.undoOf(done, reverse)), { op: "batch", undo: true, steps: [{ op: "back", of: "c" }, { op: "back", of: "a" }] });
  assert.deepEqual(plain(sel.undoOf(done.slice(0, 1), reverse)), { op: "back", of: "a" });
  assert.equal(sel.undoOf(done.slice(1, 2), reverse), null);
  assert.equal(sel.names(["x/a", "b"]), "“a” and “b”");
  assert.equal(sel.names(["a", "b", "c", "d", "e", "f"]), "“a”, “b”, “c” and 3 more");
});

// The panel on /p with the rows `tree` drawn, on `platform`, the tree holding the keyboard.
// What it asks for: `acted` (requests), `opened` (files for the editor), `asked` (the delete
// question), `toasts`.
function panel({ platform = "macos", wsl = null, trash = true, tree = ["a", "a/x", "a/y", "b", "c.txt"], dirs = ["a"] } = {}) {
  const acted = [], opened = [], asked = [], toasts = [], toggled = [], menus = [];
  const host = {
    focused: () => ({ tab: "t" }), openOverlay: spec => menus.push(spec.props.menu),
    ...sel, shared: () => null, window: () => ({ platform }), settings: () => ({ wsl }), notify: t => toasts.push(t), askToDelete: (...args) => asked.push(args),
    ops: { ...PATHS, canTrash: () => trash, canShiftDelete: on => !on && platform === "windows", trashName: () => "Trash" },
  };
  const p = view(source("main"), host);
  Object.assign(p, {
    root: "/p", on: null, tree, selection: new Set(), anchor: null, cursor: null, over: null, drag: null, entries: new Map(),
    handle: { focus() {}, is_focused: () => true }, scroll: { scroll_to_item() {} },
    entry: path => ({ dir: dirs.includes(path) }), act: r => acted.push(r),
    open: path => opened.push(path), toggle: path => toggled.push(path),
  });
  const cx = { notify() {}, stop_propagation() {} };
  const at = { x: 10, y: 10 };
  const click = (path, modifiers = {}, count = 1) => {
    p.press({ position: at, modifiers }, path, { name: PATHS.base(path), dir: dirs.includes(path) }, cx);
    p.release(cx, path, count, false);
  };
  const key = (key, modifiers = {}) => p.treeKey({ key, modifiers }, cx);
  return { p, cx, click, key, acted, opened, asked, toasts, toggled, menus };
}

test("a large attachment selection reuses indexed row types without re-scanning folders", () => {
  const tree = ["src", "src/tests", ...Array.from({ length: 300 }, (_, i) => "src/tests/" + i), "README"];
  const { p, menus } = panel({ tree });
  p.entry = () => assert.fail("repeated sibling scan");
  p.rowIndex = tree.map((path, i) => ({ path, entry: { dir: i < 2 } }));
  p.selection = new Set(tree);
  p.backgroundMenu();
  const [menu] = plain(menus);
  assert.deepEqual(menu.directories, ["src", "src/tests"]);
  assert.deepEqual(menu.selected, tree);
  assert.deepEqual(menu.selection, [{ path: "src", dir: true }, { path: "README", dir: false }]);
});

test("blank right-click distinguishes deliberate selection from startup, deselection and stale cursors", () => {
  const { p, menus, click, key } = panel({ platform: "windows" });
  function blank() { p.backgroundMenu(true); return plain(menus.at(-1)); }
  p.cursor = "a";
  assert.equal(blank().selected, undefined);
  click("a/x");
  assert.deepEqual(blank().selected, ["a/x"]);
  p.menu();
  assert.equal(menus.at(-1).selected, undefined); // header
  p.handle.is_focused = () => false;
  assert.equal(blank().selected, undefined);
  p.handle.is_focused = () => true;
  click("a", { control: true });
  click("b", { control: true });
  const multi = blank();
  assert.deepEqual(multi.selected, ["a", "a/x", "b"]);
  assert.deepEqual(multi.selection, [{ path: "a", dir: true }, { path: "b", dir: false }]);
  assert.equal(multi.shift, true);
  assert.equal(multi.paths, undefined);
  for (const path of ["a", "b", "a/x"]) click(path, { control: true });
  assert.equal(blank().selected, undefined);
  key("down");
  assert.deepEqual(blank().selected, ["a/y"]);
  p.tree = ["b"];
  assert.equal(blank().selected, undefined);
});

test("Cmd-click and Shift-click only select; a plain click clears the selection and opens as before", () => {
  const { p, click, opened, toggled } = panel();
  click("b");
  assert.deepEqual(opened, ["b"]);
  click("c.txt", { platform: true });
  assert.deepEqual(list(p.selection), ["b", "c.txt"]);
  click("a", { shift: true });
  // From the anchor (the last Cmd-click) to the row, in the order drawn.
  assert.deepEqual(list(p.selection), ["a", "a/x", "a/y", "b", "c.txt"]);
  click("a/x", { platform: true });
  assert.deepEqual(list(p.selection).sort(), ["a", "a/y", "b", "c.txt"]);
  // None of these opened a file or folded a folder.
  assert.deepEqual(opened, ["b"]);
  assert.deepEqual(toggled, []);
  // A plain click on one of them: that one alone, opened.
  click("b");
  assert.deepEqual(list(p.selection), []);
  assert.deepEqual(opened, ["b", "b"]);
  click("a");
  assert.deepEqual(toggled, ["a"]);
});

test("off macOS the selecting modifier is Ctrl, and Cmd (the Windows key) is not", () => {
  const { p, click, opened } = panel({ platform: "linux" });
  click("b");
  click("c.txt", { control: true });
  assert.deepEqual(list(p.selection), ["b", "c.txt"]);
  click("a/y", { platform: true });
  assert.deepEqual(list(p.selection), []);
  assert.deepEqual(opened, ["b", "a/y"]);
});

test("a press on one of several selected drags them all, a folder's contents with the folder", () => {
  const { p, cx } = panel();
  p.selection = new Set(["a", "a/x", "c.txt"]);
  p.press({ position: { x: 1, y: 1 }, modifiers: {} }, "c.txt", { name: "c.txt" }, cx);
  assert.deepEqual(plain(p.drag.items), [{ path: "a", name: "a", dir: true }, { path: "c.txt", name: "c.txt", dir: false }]);
  assert.equal(p.selection.size, 3);
  // A press outside the selection drags that row alone, and selects it alone.
  p.press({ position: { x: 1, y: 1 }, modifiers: {} }, "b", { name: "b" }, cx);
  assert.deepEqual(plain(p.drag.items), [{ path: "b", name: "b", dir: false }]);
  assert.equal(p.selection.size, 0);
});

test("a drop of several moves them all in one request, or refuses all of them, by the folder as it is on disk", async () => {
  const { p, acted, toasts } = panel();
  const { cx, settle } = events();
  // What b holds on disk: the tree has no listing of it (folded), and one could be cut short.
  let disk = [{ name: "other" }];
  const listed = [];
  p.listFolder = async (path, on) => { listed.push([path, on]); if (!disk) throw new Error("gone"); return disk; };
  const two = () => ({ path: "c.txt", items: [{ path: "a", name: "a", dir: true }, { path: "c.txt", name: "c.txt", dir: false }] });
  p.drag = two();
  p.aim("a/y", cx);
  assert.equal(p.over, null);
  p.aim("b", cx);
  p.release(cx, "b", 1);
  await settle();
  assert.deepEqual(listed, [["/p/b", null]]);
  assert.deepEqual(plain(acted), [{ op: "move", root: "/p", on: null, moves: [{ from: "a", to: "b/a" }, { from: "c.txt", to: "b/c.txt" }], dropped: true }]);
  disk = [{ name: "C.TXT" }];
  p.drag = two();
  p.aim("b", cx);
  p.release(cx, "b", 1);
  await settle();
  assert.equal(acted.length, 1);
  assert.deepEqual(plain(toasts.at(-1)), { title: "Couldn't move 2 items", body: "“C.TXT” already exists in b", level: "error" });
  // A folder that can't be read takes nothing.
  disk = null;
  p.drag = two();
  p.aim("b", cx);
  p.release(cx, "b", 1);
  await settle();
  assert.equal(acted.length, 1);
  assert.equal(toasts.at(-1).title, "Couldn't move 2 items");
});

test("a WSL project can move two entries differing only in case", async () => {
  const { p, acted } = panel({ platform: "windows", wsl: "Ubuntu-22.04" });
  const { cx, settle } = events();
  p.listFolder = async () => [];
  const items = ["util.ts", "Util.ts"].map(name => ({ path: name, name }));
  p.drop({ items }, "src", cx);
  await settle();
  assert.deepEqual(plain(acted[0].moves), items.map(({ name }) => ({ from: name, to: "src/" + name })));
});

test("one change at a time: another, and an undo, wait for the one that runs", async () => {
  const { p, performed, toasts } = acting();
  const { cx, settle } = events();
  p.last = { op: "move", root: "/p", on: null, from: "x", to: "y", undo: true };
  p.lastAt = Date.now();
  p.changing = true;
  p.act({ op: "move", root: "/p", on: null, from: "a", to: "d/a" }, cx);
  p.undo(cx);
  await settle();
  assert.deepEqual(performed, []);
  assert.deepEqual(toasts.map(t => t.title), ["Still busy", "Still busy"]);
  // The undo record waits for later.
  assert.equal(p.last.from, "x");
  p.changing = false;
  p.act({ op: "move", root: "/p", on: null, from: "a", to: "d/a" }, cx);
  await settle();
  assert.equal(performed.length, 1);
  assert.equal(p.changing, false);
});

test("a permanent delete that failed partway doesn't bring back the record before it", async () => {
  const { p } = acting({ b: { error: "It could not be deleted" } });
  const { cx, settle } = events();
  p.act({ op: "trash", root: "/p", on: null, from: "a" }, cx);
  await settle();
  assert.equal(p.last.op, "restore");
  p.act({ op: "delete", root: "/p", on: "vps", paths: ["b", "d"] }, cx);
  await settle();
  assert.equal(p.last, null);
});

test("Shift+↑/↓ extend the selection from the keyboard's row; a plain arrow leaves that row alone", () => {
  const { p, key } = panel();
  p.cursor = "a/x";
  key("down", { shift: true });
  key("down", { shift: true });
  assert.deepEqual(list(p.selection), ["a/x", "a/y", "b"]);
  assert.equal(p.cursor, "b");
  key("up", { shift: true });
  assert.deepEqual(list(p.selection), ["a/x", "a/y"]);
  key("up", { shift: true });
  key("up", { shift: true });
  assert.deepEqual(list(p.selection), ["a", "a/x"]);
  key("down");
  assert.deepEqual(list(p.selection), []);
  assert.equal(p.cursor, "a/x");
  // With another modifier it is not this panel's key.
  key("down", { shift: true, platform: true });
  assert.deepEqual(list(p.selection), []);
});

test("the delete key trashes the selection at once, or asks first where there is no Trash", () => {
  const trash = panel();
  trash.p.selection = new Set(["a", "a/x", "b"]);
  trash.p.removeSelected(trash.cx);
  trash.p.selection = new Set();
  trash.p.cursor = "c.txt";
  trash.p.removeSelected(trash.cx);
  assert.deepEqual(plain(trash.acted), [
    { op: "trash", root: "/p", on: null, paths: ["a", "b"] },
    { op: "trash", root: "/p", on: null, from: "c.txt" },
  ]);
  assert.deepEqual(trash.asked, []);
  // Without the keyboard, nothing.
  trash.p.handle = { is_focused: () => false };
  trash.p.removeSelected(trash.cx);
  assert.equal(trash.acted.length, 2);

  const none = panel({ trash: false });
  none.p.on = "vps";
  none.p.selection = new Set(["a", "b"]);
  none.p.removeSelected(none.cx);
  assert.deepEqual(none.acted, []);
  assert.deepEqual(plain(none.asked), [["/p", "vps", [{ path: "a", dir: true }, { path: "b", dir: false }]]]);
});

test("Delete cannot default to permanent deletion before the local platform is known", () => {
  const { p, cx, acted, asked } = panel({ platform: null, trash: false });
  p.cursor = "c.txt";
  p.removeSelected(cx);
  assert.deepEqual(acted, []);
  assert.deepEqual(asked, []);
});

test("Shift+Delete asks once for outer items only in a focused local Windows or WSL file tree", () => {
  for (const wsl of [null, "Ubuntu"]) {
    const { p, cx, acted, asked, key } = panel({ platform: "windows", wsl });
    p.root = wsl ? "/p" : "C:/p";
    p.selection = new Set(["b", "a/x", "a"]);
    key("delete", { shift: true });
    assert.deepEqual(plain(asked), [[p.root, null, [{ path: "a", dir: true }, { path: "b", dir: false }]]]);
    p.selection.clear();
    p.cursor = "c.txt";
    key("delete", { shift: true });
    assert.deepEqual(plain(asked[1][2]), [{ path: "c.txt", dir: false }]);
    p.treeKey({ key: "delete", modifiers: { shift: true }, is_held: true }, cx);
    key("delete", { shift: true, control: true });
    key("delete", { shift: true, alt: true });
    p.on = "remote";
    key("delete", { shift: true });
    p.on = null;
    p.handle.is_focused = () => false;
    key("delete", { shift: true });
    assert.equal(asked.length, 2);
    assert.equal(acted.length, 0);
  }
});

// act() with ops.perform answering from `answers` (by the item's path), the editor's moves in
// `moved`, the toasts in `toasts`.
function acting(answers = {}) {
  const performed = [], moved = [], toasts = [];
  const host = {
    ...sel, window: () => ({ platform: "macos" }), keys: () => [{ action: "file-explorer.undo", keys: "cmd-z" }],
    formatShortcut: () => "⌘Z", notify: t => toasts.push(t), setShared: (key, value) => moved.push([key, value]),
    ops: {
      ...PATHS, trashName: () => "Trash",
      perform: async r => { performed.push(r); return answers[r.from ?? r.paths?.[0] ?? r.to] ?? (r.op === "trash" ? { trashed: `/Trash/${PATHS.base(r.from)}` } : {}); },
    },
  };
  const p = view(source("main"), host);
  Object.assign(p, {
    root: "/p", on: null, turn: 0, last: null, lastAt: 0, selection: new Set(["a", "b"]), cursor: null,
    entries: new Map([["", [{ name: "a" }, { name: "b" }, { name: "d", dir: true }]], ["d", []]]), folders: new Set(["d"]),
    refresh() {}, open() {},
  });
  return { p, performed, moved, toasts };
}

test("several moves follow one another, the editor hears of each, and one undo takes all of them back", async () => {
  const { p, performed, moved, toasts } = acting();
  const { cx, settle } = events();
  p.act({ op: "move", root: "/p", on: null, moves: [{ from: "a", to: "d/a" }, { from: "b", to: "d/b" }], dropped: true }, cx);
  await settle();
  assert.deepEqual(performed.map(r => [r.op, r.from, r.to]), [["move", "a", "d/a"], ["move", "b", "d/b"]]);
  // The selection follows them.
  assert.deepEqual(list(p.selection), ["d/a", "d/b"]);
  // One record for the request, with every move, the first at its top for older editors.
  assert.equal(moved.length, 1);
  const [key, m] = moved[0];
  assert.equal(key, "file-editor.moved");
  assert.deepEqual([m.from, m.to, m.on], ["/p/a", "/p/d/a", null]);
  assert.deepEqual(plain(m.moves), [{ from: "/p/a", to: "/p/d/a" }, { from: "/p/b", to: "/p/d/b" }]);
  assert.deepEqual(plain(toasts), [{ title: "Moved 2 items", body: "to d · ⌘Z to undo" }]);
  assert.deepEqual(plain(p.last), { op: "batch", undo: true, steps: [
    { op: "move", root: "/p", on: null, from: "d/b", to: "b", undo: true },
    { op: "move", root: "/p", on: null, from: "d/a", to: "a", undo: true },
  ] });
  p.undo(cx);
  await settle();
  assert.deepEqual(performed.slice(2).map(r => [r.from, r.to]), [["d/b", "b"], ["d/a", "a"]]);
  assert.deepEqual(plain(toasts.at(-1)), { title: "Moved 2 items back", body: "“b” and “a”" });
  // An undo is not itself undone.
  assert.equal(p.last, null);
});

test("several to the Trash at once say what went, and come back with one undo; one that failed is said", async () => {
  const { p, performed, toasts } = acting({ b: { error: "denied" } });
  const { cx, settle } = events();
  p.act({ op: "trash", root: "/p", on: null, paths: ["a", "b", "d"] }, cx);
  await settle();
  assert.deepEqual(performed.map(r => [r.op, r.from]), [["trash", "a"], ["trash", "b"], ["trash", "d"]]);
  assert.deepEqual(plain(toasts), [
    { title: "Couldn't move 1 of 3 items to the Trash", body: "“b”: denied", level: "error" },
    { title: "Moved 2 items to the Trash", body: "“a” and “d” · ⌘Z to undo" },
  ]);
  p.undo(cx);
  await settle();
  assert.deepEqual(performed.slice(3).map(r => [r.op, r.trashed, r.to]), [["restore", "/Trash/d", "d"], ["restore", "/Trash/a", "a"]]);
  assert.deepEqual(plain(toasts.at(-1)), { title: "Put 2 items back", body: "“d” and “a”" });
});

test("an unverified removal is never reported as recoverable", async () => {
  const { p, toasts } = acting({ a: { trashed: null } });
  const { cx, settle } = events();
  p.act({ op: "trash", root: "/p", on: null, from: "a" }, cx);
  await settle();
  assert.equal(p.last, null);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].title, /Undo unavailable/);
});

test("a blocked restore keeps only failed steps with their original undo deadline", async () => {
  const answers = {}, { p, performed } = acting(answers);
  const { cx, settle } = events();
  p.act({ op: "trash", root: "/p", on: null, paths: ["a", "b", "d"] }, cx);
  await settle();
  const original = p.lastAt -= 1000;
  answers.b = answers.a = { error: "exists" };
  p.undo(cx);
  await settle();
  assert.deepEqual(Array.from(p.last.steps, step => step.to), ["b", "a"]);
  assert.equal(p.lastAt, original);
  delete answers.a;
  p.undo(cx);
  await settle();
  assert.equal(p.last.to, "b");
  assert.equal(p.lastAt, original);
  delete answers.b;
  p.undo(cx);
  await settle();
  assert.equal(p.last, null);
  assert.deepEqual(performed.slice(3).map(r => r.to), ["d", "b", "a", "b", "a", "b"]);
});

test("one item to the Trash says so with the undo key; a permanent delete leaves nothing to undo", async () => {
  const { p, toasts } = acting();
  const { cx, settle } = events();
  p.act({ op: "trash", root: "/p", on: null, from: "a" }, cx);
  await settle();
  assert.deepEqual(plain(toasts.at(-1)), { title: "Moved “a” to the Trash", body: "⌘Z to undo" });
  assert.equal(p.last.op, "restore");
  p.act({ op: "delete", root: "/p", on: "vps", paths: ["b", "d"] }, cx);
  await settle();
  assert.equal(p.last, null);
  assert.equal(toasts.at(-1).title, "Deleted 2 items");
});

test("the menu of several selected acts on all of them, and nothing for one alone", () => {
  const clipboard = [], requests = [], asked = [], toasts = [];
  const make = share => {
    const ops = functionsFrom(source("ops"), { notify: t => toasts.push(t) }, ["copyPath", "copyPaths", "under", "base", "parent", "within"]);
    Object.assign(ops, { canShare: () => share, canTrash: () => share, canShiftDelete: () => false, trashName: () => "Trash", request: r => requests.push(r), openPane() {} });
    return functionsFrom(source("menu"), { window: () => ({ platform: "macos" }), ops, external: { choices: () => [{ id: "code", label: "VS Code" }], isReveal: () => false }, askToDelete: (...a) => asked.push(a) }, ["rows"]).rows;
  };
  const cx = { write_to_clipboard: text => clipboard.push(text) };
  const menu = { root: "/p", path: null, project: "/p", paths: ["a", "a/x", "b"], selection: [{ path: "a", dir: true }, { path: "b", dir: false }] };
  const local = make(true)(menu);
  assert.deepEqual(Array.from(local).map(r => r.section ?? r.label), ["3 items", "Copy", "Copy Path", "Copy Relative Path", "Add to Agent…", "Move to Trash"]);
  const choose = (rows, label) => rows.find(r => r.label === label).act(cx);
  choose(local, "Copy Path");
  choose(local, "Copy Relative Path");
  assert.deepEqual(clipboard, ["/p/a\n/p/a/x\n/p/b", "a\na/x\nb"]);
  assert.equal(toasts[0].title, "Copied the paths of 3 items");
  choose(local, "Copy");
  choose(local, "Move to Trash");
  assert.deepEqual(plain(requests), [
    { op: "clip", root: "/p", paths: ["a", "b"] },
    { op: "trash", root: "/p", paths: ["a", "b"] },
  ]);
  const remote = make(false)({ ...menu, on: "vps" });
  assert.deepEqual(Array.from(remote).map(r => r.section ?? r.label), ["3 items", "Copy Path", "Copy Relative Path", "Delete Permanently…"]);
  choose(remote, "Delete Permanently…");
  assert.deepEqual(plain(asked), [["/p", "vps", [{ path: "a", dir: true }, { path: "b", dir: false }]]]);
  // One item's menu: to the Trash at once where there is one, else the question.
  const one = make(true)({ root: "/p", path: "b", dir: false });
  choose(one, "Move to Trash");
  assert.deepEqual(plain(requests.at(-1)), { op: "trash", root: "/p", from: "b" });
});

test("the permanent delete asks in red, names what goes, and says it can't be undone", () => {
  const ops = { base: PATHS.base };
  const { deleteQuestion } = functionsFrom(source("confirm"), { ops, names: sel.names }, ["deleteQuestion"]);
  const one = deleteQuestion("/p", null, [{ path: "src/a", dir: true }]);
  assert.equal(one.title, "Delete “a” permanently?");
  assert.equal(one.detail, "The folder and everything in it are deleted. This can't be undone.");
  assert.equal(one.danger, true);
  assert.deepEqual(plain(one.request), { op: "delete", root: "/p", on: null, paths: ["src/a"], dirs: [true] });
  const many = deleteQuestion("/p", "vps", ["a", "b", "c", "d", "e"].map(path => ({ path, dir: false })));
  assert.equal(many.title, "Delete 5 items permanently?");
  assert.equal(many.detail, "“a”, “b”, “c” and 2 more. This can't be undone.");
});

test("the permanent delete passes every path as an argument, and refuses one that is no entry", async () => {
  const calls = [];
  const stamps = ["regular file:1:2:3:m:c", "directory:1:3:0:m:c"];
  const { prepareDelete, perform } = functionsFrom(source("ops"), {
    sh: async (args, options) => { calls.push([args.slice(2), options]); return { code: 0, stdout: stamps.join("\n"), stderr: "" }; },
    external: {}, window: () => ({ platform: "linux" }), settings: () => ({}),
  }, ["prepareDelete", "perform"]);
  const req = { op: "delete", root: "/p", on: "vps", paths: ["a b", "it's/$(x)"], dirs: [false, true] };
  assert.match((await perform(req)).error, /verified/);
  assert.deepEqual(plain(await perform(await prepareDelete(req))), {});
  assert.deepEqual(plain(calls), [
    [["file-explorer", "/p/a b", "/p/it's/$(x)"], { on: "vps" }],
    [["file-explorer", "/p/a b", stamps[0], "/p/it's/$(x)", stamps[1]], { on: "vps", timeout: 600000 }],
  ]);
  for (const paths of [[], [""], ["a/../.."], ["."], ["a//b"], ["a\0b"], ["/"]]) {
    await assert.rejects(prepareDelete({ ...req, paths }), /Nothing to delete/);
    assert.equal((await perform({ op: "delete", root: "/p", paths })).error, "Nothing to delete");
  }
  assert.equal(calls.length, 2);
});

test("the permanent delete's script deletes what it is given, folders and links included, and nothing else", { skip: process.platform === "win32" && "a Unix shell" }, t => {
  const { DELETE_STAT, ERASE } = functionsFrom(source("ops"), {}, ["DELETE_STAT", "ERASE"]);
  const dir = mkdtempSync(join(tmpdir(), "erase "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "folder $x"));
  writeFileSync(join(dir, "folder $x", "inside"), "");
  writeFileSync(join(dir, "it's"), "");
  writeFileSync(join(dir, "kept"), "");
  mkdirSync(join(dir, "target"));
  writeFileSync(join(dir, "target", "keep me"), "");
  symlinkSync(join(dir, "target"), join(dir, "link"));
  const run = (script, ...args) => spawnSync("sh", ["-c", script, "file-explorer", ...args], { encoding: "utf8" });
  const files = ["folder $x", "it's", "link", "kept"].map(name => join(dir, name));
  const probe = run(DELETE_STAT + 'stamp "$@"', ...files);
  assert.equal(probe.status, 0, probe.stderr);
  const stamps = probe.stdout.trimEnd().split("\n");
  const r = run(ERASE, ...files.slice(0, 3).flatMap((p, i) => [p, stamps[i]]));
  assert.equal(r.status, 0, r.stderr);
  for (const name of ["folder $x", "it's", "link"]) assert.equal(existsSync(join(dir, name)), false, name);
  // The link went, not what it pointed to.
  assert.equal(existsSync(join(dir, "target", "keep me")), true);
  assert.equal(existsSync(join(dir, "kept")), true);
  // An empty path or `/` stops it before anything is deleted.
  assert.equal(run(ERASE, files[3], stamps[3], "", stamps[3]).status, 2);
  assert.equal(run(ERASE, files[3], stamps[3], "/", stamps[3]).status, 2);
  assert.equal(existsSync(join(dir, "kept")), true);
});
