// Loopy adaptation of Herdr Power Tools tests for the standalone mod directory.
import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const paneOps = host => functionsFrom(source("ops"), host, ["openPane", "base", "parent", "within", "under"]);

test("a file row requests a preview on one click and a permanent tab on double-click", () => {
  const requests = [], timers = [];
  let focusedPane = "pane";
  const host = {
    shared: () => null,
    focused: () => ({ tab: "tab", pane: focusedPane }), openOverlay() {},
    panes: () => [{ pane: "pane", tab: "tab", mod: "file-editor" }, { pane: "shell", tab: "tab", mod: null }],
    setShared: (key, request) => requests.push([key, request.temporary, request.keep === true]),
    run() {},
  };
  const panel = view(source("main"), { ...host, ops: paneOps(host) });
  let held = false;
  panel.root = "/project";
  panel.handle = { focus() { held = true; }, is_focused: () => held };
  const cx = { notify() {}, timer: { after: (_ms, f) => timers.push(f) } };
  for (const count of [1, 2]) {
    panel.drag = { path: "file" };
    panel.release(cx, "file", count);
  }
  panel.drag = { path: "file", moving: true };
  panel.release(cx, "file", 1);
  panel.drag = { path: "file" };
  panel.release(cx, "another", 1);
  // Only the single click asks the editor to keep the keyboard where it is.
  assert.deepEqual(requests, [["file-editor.open", true, true], ["file-editor.open", false, false]]);
  // The double click that followed ended the single click's taking back.
  timers.forEach(f => f(cx));
  assert.equal(held, false);
  // A single click alone takes the keyboard back to the tree, while the editor is the focused pane.
  timers.length = 0;
  panel.drag = { path: "file" };
  panel.release(cx, "file", 1);
  focusedPane = "shell";
  timers[0](cx);
  assert.equal(held, false);
  focusedPane = "pane";
  timers[1](cx);
  assert.equal(held, true);
  // Opening a popup also cancels the pending focus handoff.
  timers.length = 0;
  panel.open("file", true, false, cx);
  panel.menu();
  held = false;
  timers.forEach(f => f(cx));
  assert.equal(held, false);
  // Escape gives the keyboard to the pane: a click's taking it back is over.
  held = true;
  timers.length = 0;
  panel.drag = { path: "file" };
  panel.release(cx, "file", 1);
  panel.tree = ["file"];
  panel.treeKey({ key: "escape", modifiers: {} }, { ...cx, stop_propagation() {} });
  held = false;
  timers.forEach(f => f(cx));
  assert.equal(held, false);
});

test("only a plain double-click on a matching local file uses its default app", async () => {
  let extensions = [".pdf", ".tar.gz"];
  let tab = "one";
  const host = {
    shared(key) { assert.equal(key, "file-explorer.externalExtensions"); return extensions; },
    Date: { now: () => 2000 }, window: () => ({ platform: "macos", active: true }), focused: () => ({ tab }),
    exec: async () => ({ code: 0, stdout: "800\n" }),
  };
  const panel = view(source("main"), { ...host, ops: paneOps(host) });
  const opened = [], external = [], folded = [];
  const jobs = [], sleeps = [];
  const cx = {
    notify() {}, stop_propagation() {}, spawn(fn) { jobs.push(fn(cx)); },
    sleep(ms) { assert.equal(ms, 800); return new Promise(resolve => sleeps.push(resolve)); },
  };
  const finishTimers = async () => {
    await new Promise(resolve => setImmediate(resolve));
    for (const resolve of sleeps.splice(0)) resolve();
    await Promise.all(jobs.splice(0));
  };
  Object.assign(panel, {
    root: "/project", handle: { is_focused: () => true, focus() {} }, scroll: { scroll_to_item() {} },
    context: {}, current: context => context === panel.context,
    entry: () => ({ dir: false }), tree: ["docs/My File.PDF"], cursor: "docs/My File.PDF",
    open: (...args) => opened.push(args), act: r => external.push({ ...r }), toggle: path => folded.push(path),
  });
  const click = (count, path = panel.cursor, alt = false, drag = {}) => {
    panel.drag = { path, ...drag };
    panel.release(cx, path, count, alt);
  };
  const press = () => panel.press({ position: { x: 10, y: 10 }, modifiers: {} }, panel.cursor, { name: "My File.PDF" }, cx);
  press(); click(1);
  assert.deepEqual(opened, []);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sleeps.length, 1);
  press();
  await finishTimers(); // The second button is still down when the interval expires.
  click(2); click(3);
  assert.deepEqual(opened, []);
  assert.deepEqual(external, [{ op: "open", app: "default", dir: false, path: "/project/docs/My File.PDF" }]);
  press(); click(1);
  await finishTimers();
  assert.deepEqual(opened, [[panel.cursor, true, false, cx]]);
  assert.equal(external.length, 1);
  press(); click(1);
  panel.panelPress({ position: { x: 10, y: 1 } }, cx); // Header or padding, no row handler.
  await finishTimers();
  assert.equal(opened.length, 1);
  press(); click(1); tab = "two";
  await finishTimers();
  assert.equal(opened.length, 1);
  click(2, "bundle.TAR.GZ");
  assert.equal(external[1].path, "/project/bundle.TAR.GZ");
  panel.treeKey({ key: "enter" }, cx);
  click(2, panel.cursor, true);
  click(2, "src/main.js"); click(2, "file.pdf.bak"); click(2, "docs/.pdf");
  click(2, "folder.pdf", false, { dir: true });
  click(2, panel.cursor, false, { moving: true });
  click(2, panel.cursor, false, { select: true });
  panel.on = "remote"; click(2);
  panel.on = null; extensions = []; click(2);
  assert.deepEqual(folded, ["folder.pdf"]);
  assert.deepEqual(opened.slice(1), [[panel.cursor], [panel.cursor, false, true], ["src/main.js"],
    ["file.pdf.bak"], ["docs/.pdf"], [panel.cursor], [panel.cursor]]);
  assert.equal(external.length, 2);
});

test("the preview waits for Herdr's Linux interval or the Windows mouse setting", async () => {
  const commands = [];
  let result = { code: 0, stdout: "1500\r\n" };
  const { doubleClickMs } = functionsFrom(source("main"), { View: class {}, exec: async cmd => {
    commands.push(cmd);
    return result;
  } }, ["doubleClickMs"]);
  assert.equal(await doubleClickMs("linux"), 400);
  assert.deepEqual(commands, []);
  assert.equal(await doubleClickMs("windows"), 1500);
  assert.deepEqual(commands, ["powershell.exe"]);
  result = { code: 1, stdout: "" };
  assert.equal(await doubleClickMs("windows"), 1000);
});

// A panel on /project/src, a folder of the checkout /project, with a checkout of its own in
// `nested`: the menu of each row, and what a choice asks for.
function checkouts() {
  const menus = [], requests = [], commands = [], rightClicks = new Map();
  let id;
  const element = new Proxy({}, { get: (_, method) => (...args) => {
    if (method === "id") id = args[0];
    if (method === "on_mouse_down" && args[0] === "right") rightClicks.set(id, args[1]);
    return element;
  } });
  const terminal = { pane: "terminal", tab: "tab" };
  const existing = { pane: "diff", tab: "tab", mod: "git-diff" };
  let currentPanes = [terminal];
  const host = {
    focused: () => terminal,
    panes: () => currentPanes,
    openOverlay: overlay => menus.push(overlay.props.menu),
    setShared: (key, request) => requests.push([key, request]),
    run: (command, args) => commands.push([command, args]),
  };
  const ops = { ...paneOps(host), canShare: () => false, canTrash: () => false };
  const { rows } = functionsFrom(source("menu"), { ops, external: { choices: () => [] } }, ["rows"]);
  const { gitMarks } = functionsFrom(source("main"), { ops, View: class {} }, ["gitMarks"]);
  const panel = view(source("main"), {
    ...host, ops,
    div: () => element, h_flex: () => element, image: () => element, svg: () => element,
    fileIcon() {}, folderIcon() {},
  });
  const root = "/project", cwd = `${root}/src`, nested = `${cwd}/nested`, checkout = "/worktrees/nested";
  const git = gitMarks({ code: 0, stdout: "M  src/staged.txt\0MM src/both.txt\0?? src/new.txt\0A  src/added.txt\0AM src/edited.txt\0!! src/ignored.txt\0" }, root);
  Object.assign(panel, {
    root: cwd, top: root, on: "remote", tree: [], folders: new Set(["nested"]),
    entries: new Map([
      ["", ["staged.txt", "both.txt", "new.txt", "added.txt", "edited.txt", "ignored.txt", "clean.txt"].map(name => ({ name })).concat({ name: "nested", dir: true, repo: checkout })],
      ["nested", [{ name: "[draft].txt" }]],
    ]),
    nestedGit: new Map([["nested", gitMarks({ code: 0, stdout: " M [draft].txt\0" }, nested, checkout)]]),
  });
  panel.rows("", 0, [], {}, { git });
  const menuFor = path => { rightClicks.get(`file-${path}`)(); return menus.at(-1); };
  return { rows, menuFor, requests, commands, root, checkout, split: () => { currentPanes = [terminal]; }, shown: () => { currentPanes = [terminal, existing]; } };
}

test("Git Graph on a nested folder opens its own checkout, even without a file diff", () => {
  const { rows, menuFor, requests, checkout } = checkouts();
  rows(menuFor("nested"), null, true).find(r => r.label === "Git Graph").act();
  assert.equal(requests.at(-1)[1].root, checkout);
  assert.equal(requests.at(-1)[1].source.kind, "graph");
});

test("the Git diff action targets the clicked checkout, path and change group", () => {
  const { rows, menuFor, requests, commands, root, checkout, shown } = checkouts();
  const diff = (menu, installed = true) => rows(menu, null, installed).find(row => row.label === "Open Diff");
  for (const path of ["clean.txt", "ignored.txt", "nested"]) assert.equal(diff(menuFor(path)), undefined);
  assert.equal(diff(menuFor("staged.txt"), false), undefined);

  diff(menuFor("staged.txt")).act();
  assert.deepEqual(JSON.parse(JSON.stringify(commands.at(-1))), ["pane.split", { pane: "terminal", direction: "right", mod: "git-diff", props: { tab: "tab" } }]);
  shown();
  for (const [file, worktree, path, group] of [
    ["staged.txt", root, "src/staged.txt", "staged"],
    ["both.txt", root, "src/both.txt", "unstaged"],
    ["new.txt", root, "src/new.txt", "unstaged"],
    ["added.txt", root, "src/added.txt", "staged"],
    ["edited.txt", root, "src/edited.txt", "unstaged"],
    ["nested/[draft].txt", checkout, "[draft].txt", "unstaged"],
  ]) {
    diff(menuFor(file)).act();
    assert.deepEqual(JSON.parse(JSON.stringify(commands.at(-1))), ["pane.focus", { pane: "diff" }]);
    const [key, request] = JSON.parse(JSON.stringify(requests.at(-1)));
    assert.equal(key, "git-diff.open");
    const { at, ...target } = request;
    assert.equal(typeof at, "number");
    assert.deepEqual(target, { tab: "tab", root: worktree, on: "remote", source: { kind: "work" }, path, group });
  }
});

test("a file git has opens its history in the diff pane, by its checkout and its path there", () => {
  const { rows, menuFor, requests, commands, root, checkout, shown } = checkouts();
  const labels = (menu, installed = true) => Array.from(rows(menu, null, installed)).filter(row => row.act).map(row => row.label);
  const history = (menu, installed = true) => rows(menu, null, installed).find(row => row.label === "Open History");
  // No commit changed a file git doesn't have yet, or one it ignores; a folder has no history.
  for (const path of ["new.txt", "added.txt", "edited.txt", "ignored.txt", "nested"]) assert.equal(history(menuFor(path)), undefined);
  // The diff pane is not installed: nothing would show it.
  assert.equal(history(menuFor("clean.txt"), false), undefined);
  // A changed file has both, the diff first.
  const gitGroup = path => labels(menuFor(path)).filter(name => ["Open Diff", "Open History", "Git Blame", "Git Graph"].includes(name));
  assert.deepEqual(gitGroup("both.txt"), ["Open Diff", "Open History", "Git Blame", "Git Graph"]);
  assert.deepEqual(gitGroup("clean.txt"), ["Open History", "Git Blame", "Git Graph"]);

  history(menuFor("clean.txt")).act();
  assert.deepEqual(JSON.parse(JSON.stringify(commands.at(-1))), ["pane.split", { pane: "terminal", direction: "right", mod: "git-diff", props: { tab: "tab" } }]);
  shown();
  for (const [file, worktree, path] of [
    ["clean.txt", root, "src/clean.txt"],
    ["staged.txt", root, "src/staged.txt"],
    ["nested/[draft].txt", checkout, "[draft].txt"],
  ]) {
    history(menuFor(file)).act();
    assert.deepEqual(JSON.parse(JSON.stringify(commands.at(-1))), ["pane.focus", { pane: "diff" }]);
    const [key, request] = JSON.parse(JSON.stringify(requests.at(-1)));
    assert.equal(key, "git-diff.open");
    const { at, ...target } = request;
    assert.equal(typeof at, "number");
    assert.deepEqual(target, { tab: "tab", root: worktree, on: "remote", source: { kind: "history", path } });
  }
});

test("keyboard navigation follows visible tree rows and the explicit reveal opens only the ancestor path", () => {
  const opened = [], scrolled = [], toggled = [];
  let file = "lib/src/main.js", refreshed = 0;
  const parent = p => p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const panel = view(new URL("../mods/file-explorer/main.js", import.meta.url), { ops: { parent }, notify() {} });
  const cx = { notify() {}, stop_propagation() {} };
  Object.assign(panel, {
    handle: { focus() {}, is_focused: () => true }, scroll: { scroll_to_item(i) { scrolled.push(i); } },
    folders: new Set(["docs"]), activeFile: () => file, refresh() { refreshed++; },
    entry: p => ({ dir: ["lib", "lib/src"].includes(p) }), open: p => opened.push(p),
    toggle: p => { toggled.push(p); panel.folders.delete(p); },
    tree: ["docs", "lib", "lib/src", file, "readme.md"],
  });
  panel.reveal(cx);
  assert.equal(refreshed, 1);
  assert.equal(panel.cursor, file);
  assert.deepEqual([...panel.folders], ["docs", "lib", "lib/src"]);
  const key = key => panel.treeKey({ key, modifiers: {} }, cx);
  key("left"); assert.equal(panel.cursor, "lib/src");
  key("right"); key("enter"); assert.deepEqual(opened, [file]);
  key("up"); key("left"); assert.deepEqual(toggled, ["lib/src"]);
  key("down"); assert.equal(scrolled.at(-1), 3);
  file = null; panel.reveal(cx); assert.equal(refreshed, 1);
});
