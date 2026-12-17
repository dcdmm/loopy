import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom, events, view } from "./mod-view.mjs";
import * as tree from "../mods/loopy-projects/tree.js";

const src = file => new URL("../mods/loopy-projects/" + file + ".js", import.meta.url);
const plain = value => JSON.parse(JSON.stringify(value));
const space = (id, folder, extra = {}) => ({
  id, name: id, folder, machine: null, tabs: [{ id: id + "-tab", panes: 1 }], ...extra,
});
const pane = (terminal, id, extra = {}) => ({
  pane: terminal + "-pane", terminal, tab: id + "-tab", program: { name: "bash", shell: true }, ...extra,
});
const term = (address, parent, status, pid) => ({ address, parent, status, pid, state: "live" });
const agent = (address, status, extra = {}) => ({ address, status, space: "main", program: { name: "Codex", agent: true }, ...extra });
const spaceList = [space("hotfix", "/wt"), space("main", "/repo", { active: true }), space("other", "/repo", { machine: "build" })];
const git = {
  '[null,"/repo"]': { top: "/repo", branch: "main", repo: "local" },
  '[null,"/wt"]': { top: "/wt", branch: "fix", repo: "local", linked: true },
  '["build","/repo"]': { branch: "build", repo: "remote", linked: true },
};
function example() {
  return tree.projectTree(spaceList,
    [pane("one", "main"), pane("two", "main"), pane("dev", "main"), pane(null, "main", { mod: "file-editor" }), pane("wt", "hotfix")],
    [agent("one", "working"), agent("two", "done"), agent("wt", "blocked", { space: "hotfix" })],
    [term("dev", null, "done", 21), term("one", null, "working", 22), term("two", "one", "done", 23),
      term("third", "two", "error", 24), term("wt", null, "blocked", 25), term("other", "unrelated", "working", 26),
      { ...term("gone", "one", "blocked", 27), state: "finished" }],
    { terminal: "third" }, git);
}

test("Projects contains the search header and tree and retains the Herdr footer", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  const sidebar = layout.children.find(node => node.id === "sidebar");
  assert.deepEqual(sidebar.children.map(n => n.content), [
    { mod: "loopy-projects", props: { part: "top" } },
    { mod: "loopy-projects" },
    { mod: "sheet-side", props: { part: "foot" } },
  ]);
  assert.equal(layout.options.helpers.default, "show");
});

test("the Loopy portrait belongs to the search box, with the original palette action and sidebar toggle", () => {
  const images = [], buttons = new Map(), actions = [], storage = new Map();
  let width = 268;
  function element() {
    let id;
    const el = new Proxy({}, { get: (_, method) => (...args) => {
      if (method === "when" && args[0]) args[1](el);
      if (method === "id") id = args[0];
      if (method === "on_click") buttons.set(id, args[0]);
      return el;
    } });
    return el;
  }
  const { formatShortcut } = functionsFrom(src("shortcut"), {}, ["formatShortcut"]);
  const { sidebarHeader } = functionsFrom(src("header"), {
    formatShortcut, window: () => ({ platform: "windows" }),
    keys: () => [{ section: "global", action: "app.palette", keys: "ctrl-shift-p" }],
    layout: () => ({ children: [{ id: "sidebar", size: { px: width } }] }), layoutOptions: () => ({}),
    shared: k => storage.get(k), setShared: (k, v) => storage.set(k, v),
    run: (action, args) => actions.push([action, args?.px]),
    image: path => { images.push(path); return element(); }, div: element, svg: element, h_flex: element,
  }, ["sidebarHeader"]);
  const panel = view(src("main"), { props: () => ({ part: "top" }), theme: () => ({}), sidebarHeader });
  panel.init({}, {});
  panel.render();
  buttons.get("sheet-search")();
  buttons.get("sheet-sidebar-toggle")();
  width = 44;
  buttons.clear();
  panel.render();
  assert.ok(!buttons.has("sheet-search"));
  buttons.get("sheet-sidebar-toggle")();
  assert.deepEqual(images, ["mods/loopy-projects/loopy.png"]);
  assert.deepEqual(actions, [["app.palette", undefined], ["layout.resize", 44], ["layout.resize", 268]]);
});

test("the search portrait has transparency and the Windows launcher has multiple icon sizes", () => {
  const png = readFileSync(new URL("../mods/loopy-projects/loopy.png", import.meta.url));
  assert.equal(png.readUInt32BE(16), png.readUInt32BE(20));
  assert.equal(png[25], 6); // RGBA
  const ico = readFileSync(new URL("../mods/loopy-projects/loopy.ico", import.meta.url));
  assert.equal(ico.readUInt16LE(2), 1);
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256);
  for (const size of [16, 24, 32, 48, 64, 128, 256]) assert.ok(sizes.includes(size));
  // The launcher should embed the same portrait that the search field loads.
  const entry = 6 + sizes.indexOf(png.readUInt32BE(16)) * 16;
  const offset = ico.readUInt32LE(entry + 12), length = ico.readUInt32LE(entry + 8);
  assert.deepEqual(ico.subarray(offset, offset + length), png);
});

test("worktrees, split panes and unpaned helpers are placed once and rolled up through folds", () => {
  const roots = example();
  assert.deepEqual(roots.map(p => p.label), ["main", "other"]);
  const [main] = roots, row = [];
  tree.walk(roots, (node, depth) => { row.push([node.address ?? node.label, depth]); });
  assert.deepEqual(row, [["main", 0], ["one", 1], ["two", 2], ["third", 3], ["dev", 1], ["hotfix", 1], ["wt", 2], ["other", 0]]);
  assert.deepEqual(main.counts, { agents: 4, working: 1, blocked: 2, done: 1, idle: 0, shells: 1 });
  assert.equal(main.containsFocus, true);
  assert.equal(main.children[0].urgent, "blocked");
  assert.equal(main.children[1].status, null);
  assert.equal(main.children[2].counts.blocked, 1);
  const { processIds } = functionsFrom(src("details"), tree, ["processIds"]);
  assert.deepEqual(Array.from(processIds(main)), [21, 22, 23, 24]);
  assert.deepEqual(Array.from(processIds(main.children[2])), [25]);
});

test("clicks select the space, focus a pane or peek at a helper without a pane", () => {
  const [p] = example(), calls = [];
  tree.walk([p], n => { tree.jump(n, (...args) => calls.push(args)); });
  assert.deepEqual(calls.slice(0, 5), [
    ["space.select", { id: "main" }], ["pane.focus", { pane: "one-pane" }],
    ["pane.focus", { pane: "two-pane" }], ["terminal.peek", { terminal: "third" }],
    ["pane.focus", { pane: "dev-pane" }],
  ]);
});

test("cycles, detached sessions, missing reports and pinned agents keep a bounded, stable tree", () => {
  const [root] = tree.projectTree([spaceList[1]], [pane("a", "main"), pane("b", "main"), pane("c", "main", { app: "agy" })],
    [agent("b", "idle", { pinned: true, pane_name: "Review" })],
    [term("a", "x"), term("x", "a", "working"), term("b", "lost"), term("y", "y")], {}, {});
  const names = [];
  tree.walk(root.children, n => names.push(n.address));
  assert.deepEqual(names, ["b", "a", "x", "c"]);
  assert.equal(root.children[0].label, "Review");
  assert.equal(root.children[2].isAgent, true);
  assert.equal(root.children[2].status, null);
});

test("note editor round-trips multiple lines, isolates machines and projects, supports clearing", () => {
  const writes = new Map(), closed = [];
  const { Note } = functionsFrom(src("card"), {
    shared: k => writes.get(k), setShared: (k, v) => writes.set(k, v), closeOverlay: id => closed.push(id),
    TextareaState: { new: ({ value }) => ({ value: () => value, on() {}, focus() {} }) },
  }, ["Note"]);
  const key = tree.noteKey(spaceList[1], "wsl:Ubuntu"), props = { note: { key }, overlay: 4 };
  const note = new Note(props);
  note.input.value = () => "  跟进\n测试  ";
  note.save();
  assert.equal(new Note(props).input.value(), "跟进\n测试");
  assert.equal(tree.noteKey({ ...spaceList[1], name: "renamed" }, "wsl:Ubuntu"), key);
  assert.notEqual(tree.noteKey(spaceList[1], "windows"), key);
  assert.notEqual(tree.noteKey(spaceList[0], "wsl:Ubuntu"), key);
  note.input.value = () => "  ";
  note.save();
  assert.equal(new Note(props).input.value(), "");
  assert.deepEqual(closed, [4, 4]);
});

test("Git counts paths once, parses divergence and ignores binary and rename path fields", () => {
  const { parseStatus, parseNumstat } = functionsFrom(src("details"), {}, ["parseStatus", "parseNumstat"]);
  assert.deepEqual(plain(parseStatus("# branch.head fix\0# branch.ab +3 -2\0" + "2 R. details new\0? old\0? two\nwords\0u UU conflict\0")),
    { branch: "fix", ahead: 3, behind: 2, files: 3 });
  assert.deepEqual(plain(parseNumstat("1\t2\tthing\0-\t-\tbin\0" + "2\t3\t\0" + "55\t66\told\0new\0")), { added: 3, removed: 5 });
});

test("real Git snapshot covers the initial index and combined tracked edits without counting untracked lines", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "loopy projects-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const { changes } = functionsFrom(src("details"), {
    exec: async (cmd, args, opts) => {
      assert.equal(cmd, "git");
      assert.equal(opts.on, null);
      assert.equal(opts.cwd, cwd);
      assert.ok(!args.some(a => ["fetch", "pull", "push"].includes(a)));
      return { code: 0, stdout: git(...args) };
    },
  }, ["changes"]);
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "file"), "a\nb\n");
    git("add", "file");
    const initial = await changes(cwd);
    assert.equal(initial.added, 2);
    assert.equal(initial.initial, true);
    git("-c", "user.name=Project Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
    renameSync(join(cwd, "file"), join(cwd, "two words"));
    git("add", "-A");
    writeFileSync(join(cwd, "two words"), "a\nb\nthree\n");
    writeFileSync(join(cwd, "未跟踪"), "untracked\n");
    const info = await changes(cwd);
    assert.equal(info.branch, "main");
    assert.equal(info.files, 2);
    assert.equal(info.added - info.removed, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("hover details are local, deduplicated, expire, and never mix two checkouts", async () => {
  const { cx, settle } = events(), calls = [];
  let now = 1;
  const { Details } = functionsFrom(src("details"), {
    ...tree, checking: () => false, settings: () => ({ wsl: "Ubuntu" }), Date: { now: () => now },
    window: () => ({ platform: "windows" }), appHome: () => "C:/Herdr", readTextFile: async () => "sample",
    exec: async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      if (cmd === "git") return { code: 0, stdout: "# branch.head main\0" };
      return { code: 0, stdout: '{"cpu":2,"ports":[8080],"memory":32768}' };
    },
  }, ["Details"]);
  const [main, remote] = example(), details = new Details();
  details.load(remote, cx);
  assert.equal(calls.length, 0);
  details.load(main, cx);
  details.load(main, cx);
  await settle();
  details.load(main, cx);
  assert.equal(calls.length, 2);
  assert.equal(details.entry(main).git.files, 0);
  assert.equal(details.entry(main).resources.ports[0], 8080);
  assert.equal(calls[1].cmd, "python3");
  assert.deepEqual(Array.from(calls[1].args.slice(-4)), ["21", "22", "23", "24"]);
  const changed = { ...main, folder: "/new" };
  assert.equal(details.entry(changed), null);
  details.load(changed, cx);
  await settle();
  assert.equal(calls.length, 4);
  assert.equal(details.entry(main), null);
  now += 6000;
  details.load(changed, cx);
  await settle();
  assert.equal(calls.length, 6);
});

test("folding hides descendants, retains the blocked badge, and keeps keyboard order on reveal", () => {
  const actions = [], ids = new Map(), storage = new Map(), pictures = [];
  let order, width = 268;
  function element() {
    const target = {};
    const proxy = new Proxy(target, { get: (_, k) => (...args) => {
      if (k === "id") ids.set(args[0], target);
      if (k === "when" && args[0]) args[1](proxy);
      if (k === "on_click") target.click = args[0];
      if (k === "on_size_change") target.size = args[0];
      return proxy;
    } });
    return proxy;
  }
  const host = {
    ...tree, projectTree: example, theme: () => ({}), spaces: () => spaceList, focused: () => ({}),
    agents: () => [], panes: () => [], terminals: () => [], settings: () => ({}), checking: () => true,
    layout: () => ({ children: [{ id: "sidebar", size: { px: width } }] }), layoutOptions: () => ({}),
    props: () => null, window: () => ({ platform: "windows" }), shared: () => null,
    setAgentOrder: a => { order = Array.from(a); }, run: (cmd, arg) => actions.push([cmd, arg]),
    div: element, h_flex: element, v_flex: element, svg: element, image: name => { pictures.push(name); return element(); },
    HoverCard: { new: element }, ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    localStorage: { getItem: k => storage.get(k) }, projectMark: () => ({ label: "project", mark: element() }),
    Details: class { entry() { return null; } load() { assert.fail("reading a card before it is visible"); } },
    SpaceList: class {
      folded = new Set();
      save(k, v) { storage.set(k, JSON.stringify(v)); }
      colors() { return {}; }
      grouped(t, rail, roots, draw) { return draw(roots, 0); }
    },
  };
  const card = functionsFrom(src("card"), host, ["icon", "withCard"]);
  const makeView = () => {
    const panel = view(src("main"), { ...host, ...card });
    panel.init({}, {});
    return panel;
  };
  const cx = { stop_propagation() {}, notify() {} };
  let panel = makeView();
  const render = () => { ids.clear(); panel.render(); };
  render();
  assert.deepEqual(order, ["one", "two", "wt"]);
  assert.ok(ids.has("terminal-third"));
  assert.ok(pictures.includes("icons/codex.svg"));
  ids.get("toggle-terminal-one").click(null, cx);
  ids.get("toggle-project-main").click(null, cx);
  panel = makeView();
  render();
  assert.ok(!ids.has("terminal-third"));
  assert.ok(ids.has("working-project-main"));
  assert.deepEqual(order, ["one", "two", "wt"]);
  ids.get("blocked-project-main").click(null, cx);
  assert.deepEqual(actions, [["terminal.peek", { terminal: "third" }]]);
  render();
  assert.ok(ids.has("terminal-third"));
  width = 44;
  render();
  assert.ok(ids.has("project-main") && !ids.has("terminal-one"));
  assert.deepEqual(order, ["one", "two", "wt"]);
});

test("real linked checkout is nested by its common Git directory without moving a space", async () => {
  const folder = mkdtempSync(join(tmpdir(), "loopy trees-"));
  const main = join(folder, "main"), linked = join(folder, "a linked tree");
  const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const { SpaceList } = functionsFrom(src("spaces"), {
    ...tree, checking: () => true, localStorage: { getItem: () => null },
    exec: async (cmd, args, options) => {
      assert.equal(cmd, "git");
      assert.equal(options.on, null);
      try { return { code: 0, stdout: git(options.cwd, args) }; }
      catch (e) { return { code: e.status, stderr: e.stderr }; }
    },
  }, ["SpaceList"]);
  try {
    git(folder, ["init", "-q", "-b", "main", main]);
    git(main, ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "root", "--allow-empty"]);
    git(main, ["worktree", "add", "-qb", "topic", linked]);
    const list = new SpaceList({}, false);
    list.watch = () => {};
    const spaces = [space("feature", linked), space("primary", main)];
    const { places } = tree.locations(spaces, []);
    for (const p of places) await list.check(p.key, {});
    const roots = tree.projectTree(spaces, [], [], [], null, list.git);
    assert.equal(roots.length, 1);
    assert.equal(roots[0].branch, "main");
    assert.equal(roots[0].children[0].branch, "topic");
    assert.equal(spaces[0].name, "feature");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
