import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom, events, view } from "./mod-view.mjs";
import * as tree from "../mods/loopy-projects/tree.js";
import * as catalog from "../mods/loopy-projects/catalog.js";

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

test("the 40px activity bar stays outside the collapsible sidebar and the terminal sheet", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  const [rail, sidebar, work] = layout.children;
  assert.deepEqual(layout.children.map(n => n.id), ["activity", "sidebar", "work"]);
  assert.deepEqual([rail.min, rail.size.px, rail.max], [40, 40, 40]);
  assert.deepEqual(rail.content, { mod: "loopy-projects", props: { activity: true } });
  const [content, divider] = sidebar.children;
  assert.equal(layout.resizable, false);
  assert.equal(sidebar.type, "row");
  assert.equal(sidebar.resizable, false);
  assert.deepEqual([sidebar.min, sidebar.size.px, sidebar.max], [240, 300, 640]);
  assert.deepEqual([divider.min, divider.size.px, divider.max], [6, 6, 6]);
  assert.deepEqual(divider.content, { mod: "loopy-projects", props: { sidebarDivider: true } });
  const [header, body] = content.children;
  assert.deepEqual(header.content, { mod: "loopy-projects", props: { paletteHeader: true } });
  assert.equal(header.size.px, work.children.find(n => n.id === "tabs").size.px);
  assert.equal(header.size.px, 46);
  assert.equal(body.type, "stack");
  assert.equal(body.active, "projects");
  assert.equal(body.children.find(c => c.id === "projects").content.mod, "loopy-projects");
  const session = work.children.find(n => n.id === "session-view");
  const sheet = session.children.find(n => n.id === "work-body").children.find(n => n.id === "sheet");
  assert.deepEqual(sheet.children.map(c => c.id), ["pane-frames"]);
  assert.equal(layout.options.helpers.default, "show");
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
    settings: () => ({}),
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

test("WSL project cards match native Git in one call for clean, initial and renamed files", {
  skip: process.platform !== "linux",
}, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "loopy cards-"));
  const run = (command, args) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const git = (...args) => run("git", args);
  const calls = [];
  let wsl;
  const { changes } = functionsFrom(src("details"), {
    settings: () => ({ wsl }),
    exec: async (cmd, args, options) => {
      assert.equal(options.on, null);
      assert.equal(options.cwd, cwd);
      calls.push(cmd);
      return { code: 0, stdout: run(cmd, args) };
    },
  }, ["changes"]);
  async function compare() {
    wsl = null;
    const expected = await changes(cwd);
    calls.length = 0;
    wsl = "Ubuntu";
    assert.deepEqual(plain(await changes(cwd)), plain(expected));
    assert.deepEqual(calls, ["/bin/sh"]);
    return expected;
  }
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "before\n? old"), "one\ntwo\n");
    git("add", "-A");
    assert.equal((await compare()).added, 2);
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
    assert.equal((await compare()).files, 0);
    writeFileSync(join(cwd, "? only\n2 more"), "ignored line count\n");
    assert.equal((await compare()).files, 1);
    renameSync(join(cwd, "before\n? old"), join(cwd, "new 名字"));
    git("add", "-u");
    git("add", "new 名字");
    writeFileSync(join(cwd, "new 名字"), "one\ntwo\nthree\n");
    assert.equal((await compare()).files, 2);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("an incomplete project card falls back and a failed diff retains branch information", async () => {
  let calls = 0;
  const { changes } = functionsFrom(src("details"), {
    settings: () => ({ wsl: "Ubuntu" }),
    exec: async () => [
      { code: 0, stdout: "# branch.head main\n? a\0partial" },
      { code: 0, stdout: "# branch.head main\0? a\0" },
      { code: 0, stdout: "" },
      { code: 2, stdout: "# branch.head main\n? a\0" },
      { code: 1, stderr: "fatal: not a git repository" },
    ][calls++],
  }, ["changes"]);
  assert.deepEqual(plain(await changes("/repo")), { branch: "main", files: 1, added: 0, removed: 0 });
  assert.deepEqual(plain(await changes("/repo")), { branch: "main", files: 1 });
  assert.deepEqual(plain(await changes("/plain")), { plain: true });
  assert.equal(calls, 5);
});

test("hover details are local, deduplicated, expire, and never mix two checkouts", async () => {
  const { cx, settle } = events(), calls = [];
  let now = 1;
  const { Details } = functionsFrom(src("details"), {
    ...tree, checking: () => false, settings: () => ({ wsl: "Ubuntu" }), Date: { now: () => now },
    window: () => ({ platform: "windows" }), appHome: () => "C:/Herdr", readTextFile: async () => "sample",
    exec: async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      if (cmd === "/bin/sh") return { code: 0, stdout: "# branch.head main\0\0" };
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

test("project cards prepare on hover and fetch details only when shown", () => {
  const ids = new Map(), reads = [], drawn = [], opened = [];
  let paints = 0;
  const cx = { notify() { paints++; } };
  function element() {
    const node = {};
    const el = new Proxy(node, { get: (target, key) => key in target ? target[key] : (...args) => {
      if (key === "id") ids.set(args[0], node);
      if (key === "when" && args[0]) args[1](el);
      if (key === "on_hover") node.hovered = args[0];
      if (key === "on_size_change") node.sizeChanged = args[0];
      if (key === "on_click") node.click = args[0];
      return el;
    } });
    return el;
  }
  const { withCard } = functionsFrom(src("card"), {
    ...tree, div: element, h_flex: element, v_flex: element, svg: element,
    HoverCard: { new: element }, openOverlay: options => opened.push(options.props.note),
  }, ["withCard"]);
  const details = { entry(p) { drawn.push(p.key); }, load(p) { reads.push(p.key); } };
  const render = () => {
    ids.clear();
    drawn.length = 0;
    for (const [key, machine] of [["a", null], ["b", "remote"], ["c", null]]) {
      const project = { key, space: { machine }, label: key, noteKey: "note-" + key, counts: {} };
      withCard({}, project, element().id(key), details, null);
    }
  };
  render();
  assert.deepEqual(drawn, []);
  ids.get("a").hovered(false, cx);
  assert.equal(paints, 0);
  ids.get("a").hovered(true, cx);
  assert.equal(paints, 1);
  render();
  assert.deepEqual(drawn, ["a"]);
  assert.deepEqual(reads, []);
  ids.get("details-a").sizeChanged({}, cx);
  ids.get("b").hovered(true, cx);
  render();
  assert.deepEqual(drawn, ["a", "b"]);
  ids.get("note-a").click();
  assert.deepEqual(plain(opened), [{ key: "note-a", name: "a" }]);
  ids.get("details-b").sizeChanged({}, cx);
  ids.get("pending-c").sizeChanged({}, cx);
  render();
  assert.deepEqual(drawn, ["b", "c"]);
  assert.deepEqual(reads, ["a", "b"]);
  ids.get("details-c").sizeChanged({}, cx);
  assert.deepEqual(reads, ["a", "b", "c"]);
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
    ...tree, ...catalog, projectTree: example, theme: () => ({}), spaces: () => spaceList, focused: () => ({}),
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
  const colors = functionsFrom(src("terminal-colors"), host, ["terminalColors"]);
  const makeView = () => {
    const panel = view(src("main"), { ...host, ...card, ...colors });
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
    ...tree, checking: () => true, settings: () => ({}), localStorage: { getItem: () => null },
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
