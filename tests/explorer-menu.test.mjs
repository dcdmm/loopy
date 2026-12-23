import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const file = { root: "/repo", project: "/repo", repo: "/repo", tab: "t", path: "LICENSE",
  history: { root: "/repo", path: "LICENSE" } };
const folder = { ...file, path: "themes", dir: true, history: null };
const labels = popup => Array.from(popup.choices, r => r.label);
const flush = () => new Promise(resolve => setImmediate(resolve));

// Share the module across a persistent Files view and successive popups.
function fixture(localWindows = false, ready = true) {
  let menu, now = 1000, key, modifiers, paints = 0, stopped = 0;
  const reads = [], apps = [], dialogs = [], closed = [], clicks = new Map(), timers = [];
  const requests = [], asked = [], visuals = new Map(), terminals = [], previews = [];
  const host = {
    window: () => ready ? { platform: localWindows ? "windows" : "linux" } : null,
    props: () => ({ menu, overlay: "test" }), theme: () => ({ ansi1: "red", foreground: "normal" }), Date: { now: () => now },
    askToDelete: (...args) => asked.push(args),
    openTerminal: path => terminals.push(path),
    ScrollHandle: { new() {} }, appHome: () => "/app",
    readTextFile: () => new Promise(resolve => reads.push(resolve)),
    external: {
      load: (_, preview) => new Promise(resolve => { apps.push(resolve); previews.push(preview); }),
      choices: state => state?.checking ? [{ label: "Open in VS Code", id: "vscode", checking: state.checking }]
        : state?.desktop ? [{ label: "Show in File Explorer", id: "reveal" }]
        : state ? [{ label: "Open in " + state, id: "code" }] : [],
      isReveal: () => false,
    },
    openOverlay: spec => dialogs.push(spec.props.naming), closeOverlay: id => closed.push(id),
  };
  const ops = functionsFrom(source("ops"), {}, ["under", "base", "parent"]);
  host.ops = { ...ops, canShare: on => localWindows && !on, canTrash: on => localWindows && !on,
    canShiftDelete: on => localWindows && !on, request: r => requests.push(r), trashName: () => "Trash" };
  host.div = host.svg = host.v_flex = host.h_flex = () => {
    let id;
    const visual = { text: [] };
    const el = new Proxy({}, { get: (_, k) => (a, b) => {
      if (k === "visual") return visual;
      if (k === "id") { id = a; visuals.set(id, visual); }
      if (k === "child") visual.text.push(...(typeof a === "string" ? [a] : a.visual().text));
      if (k === "tooltip") visual.tip = a;
      if (k === "text_color") visual.color = a;
      if (k === "on_click") clicks.set(id, a);
      if (k === "on_key_down") key = a;
      if (k === "on_modifiers_changed") modifiers = a;
      if (k === "when" && a) b(el);
      return el;
    } });
    return el;
  };
  const { Menu } = functionsFrom(source("menu"), host, ["Menu"]);
  const cx = {
    focus_handle: () => ({ focus() {} }), notify: () => paints++, stop_propagation() { stopped++; },
    spawn(fn) {
      let done = false;
      fn(cx).then(() => { done = true; });
      return { is_done: () => done };
    },
    sleep: ms => new Promise(resolve => timers.push({ at: now + ms, resolve })),
  };
  async function advance(ms) {
    await flush();
    now += ms;
    for (const timer of timers.splice(0)) {
      if (timer.at <= now) timer.resolve();
      else timers.push(timer);
    }
    await flush();
  }
  function open(target) {
    menu = target;
    const popup = new Menu();
    popup.init(cx);
    popup.render();
    return popup;
  }
  return { open, advance, reads, apps, previews, dialogs, closed, clicks, requests, asked, visuals, paints: () => paints, terminals, stopped: () => stopped,
    attach: () => { ready = true; },
    shift: shift => modifiers({ modifiers: { shift } }, cx),
    warm: () => Menu.preload(cx, null), press: (name, extra) => key({ key: name, ...extra }, cx) };
}

test("the first background popup probes desktop apps as soon as the window attaches", async () => {
  const f = fixture(true, false);
  const popup = f.open({ root: "/repo", repo: "/repo", tab: "t" });
  assert.equal(f.apps.length, 0);
  f.reads[0]("{}");
  f.attach();
  await f.advance(16);
  assert.equal(f.apps.length, 1);
  assert.equal(popup.list, undefined);
  f.apps[0]("VS Code");
  await f.advance(16);
  assert.ok(labels(popup).includes("Open in VS Code"));
  assert.ok(labels(popup).includes("Git Graph"));
  assert.deepEqual(labels(popup), labels(f.open({ root: "/repo", repo: "/repo", tab: "t" })));
  assert.equal(f.paints(), 1);
});

test("a slow app probe still offers the Windows file manager without moving rows later", async () => {
  const f = fixture(true);
  const popup = f.open({ root: "C:/repo" });
  await f.advance(405);
  const before = labels(popup);
  assert.ok(before.includes("Show in File Explorer"));
  f.apps[0]("VS Code");
  await f.advance(50);
  assert.deepEqual(labels(popup), before);
  assert.equal(f.paints(), 1);
});

test("a slow launcher enables in place without stealing keyboard focus or allowing an unverified click", async () => {
  for (const found of [true, false]) {
    const f = fixture(true);
    const popup = f.open({ root: "/repo", tab: "t" });
    let finish;
    const checking = new Promise(resolve => { finish = resolve; });
    f.previews[0]({ checking });
    await f.advance(16);
    popup.render();
    const layout = Array.from(popup.list, r => r.label);
    const id = "mi-" + layout.indexOf("Open in VS Code");
    assert.ok(!labels(popup).includes("Open in VS Code"));
    assert.equal(f.clicks.has(id), false);
    const terminal = labels(popup).indexOf("Open in Integrated Terminal");
    for (let i = 0; i < terminal; i++) f.press("down");
    const current = popup.choices[popup.at];
    assert.equal(current.label, "Open in Integrated Terminal");
    finish(found);
    f.apps[0](found ? "VS Code" : { desktop: true });
    await f.advance(750);
    popup.render();
    assert.deepEqual(Array.from(popup.list, r => r.label), layout);
    assert.equal(popup.choices[popup.at], current);
    assert.equal(f.clicks.has(id), found);
    if (found) {
      f.clicks.get(id)({});
      assert.equal(f.requests[0].app, "vscode");
      assert.equal(f.requests[0].path, "/repo");
    } else assert.deepEqual(f.requests, []);
  }
});

test("a multi-select popup opened before its window never defaults to permanent deletion", async () => {
  for (const attach of [true, false]) {
    const f = fixture(true, false);
    const popup = f.open({ ...file, paths: ["a", "b"] });
    assert.equal(popup.list, undefined);
    assert.equal(f.clicks.size, 0);
    if (attach) f.attach();
    await f.advance(attach ? 16 : 420);
    if (attach) assert.equal(labels(popup).at(-1), "Delete");
    else {
      assert.deepEqual(f.closed, ["test"]);
      assert.equal(popup.list, undefined);
    }
    assert.deepEqual(f.asked, []);
    assert.deepEqual(f.requests, []);
  }
});

test("Ctrl+X, C and V in the popup use the clicked row without reaching the terminal", async () => {
  for (const [key, op] of [["x", "cut"], ["c", "clip"], ["v", "paste"]]) {
    const f = fixture(true);
    f.warm();
    f.apps[0]("VS Code");
    f.reads[0]("{}");
    await f.advance(1);
    const popup = f.open({ ...file, path: "src/example.js" });
    const i = popup.list.findIndex(row => row.key === "Ctrl+" + key.toUpperCase());
    if (key === "v") {
      assert.equal(i, -1);
      assert.ok(!popup.list.some(row => row.label?.startsWith("Paste")));
    } else assert.ok(f.visuals.get("mi-" + i).text.includes("Ctrl+" + key.toUpperCase()));
    f.press(key, { modifiers: { control: true, shift: true } });
    f.press(key, { modifiers: { control: true }, is_held: true });
    assert.equal(f.requests.length, 0);
    f.press(key, { modifiers: { control: true } });
    assert.deepEqual(f.closed, ["test"]);
    assert.equal(f.requests.length, 1);
    const [request] = f.requests;
    assert.equal(request.op, op);
    if (op === "paste") assert.equal(request.to, "src");
    else assert.equal(request.paths?.[0] ?? request.from, "src/example.js");
  }
});

test("Ctrl+V works during popup loading and uses the clicked directory independently of selection", async () => {
  for (const warm of [true, false]) {
    for (const [target, to] of [
      [{}, ""],
      [{ selected: ["src/a"], selection: [{ path: "src/a" }] }, ""],
      [{ path: "src/lib", dir: true }, "src/lib"],
      [{ path: "src/lib/a.js" }, "src/lib"],
      [{ path: "a.js" }, ""],
      [{ path: "dir/file", paths: ["dir/file", "b"] }, "dir"],
    ]) {
      const f = fixture(true);
      if (warm) {
        f.warm();
        f.apps[0]("VS Code");
        f.reads[0]("{}");
        await f.advance(1);
      }
      const popup = f.open({ root: "/repo", ...target });
      if (!warm && !target.paths) assert.equal(popup.list, undefined);
      f.press("v", { modifiers: { control: true } });
      assert.equal(f.stopped(), 1);
      assert.deepEqual(f.closed, ["test"]);
      assert.deepEqual(f.requests.map(r => [r.op, r.root, r.to]), [["paste", "/repo", to]]);
    }
  }
});

test("paste shortcut ignores remote folders and ambiguous multi-selections", () => {
  for (const target of [{ on: "remote", path: "src", dir: true }, { paths: ["a", "b"] }]) {
    const f = fixture(true);
    f.open({ root: "/repo", ...target });
    f.press("v", { modifiers: { control: true } });
    assert.equal(f.stopped(), 1);
    assert.deepEqual([...f.closed, ...f.requests], []);
  }
});

test("Shift changes one Delete row in place and releasing it before a click uses the trash", () => {
  const f = fixture(true);
  const popup = f.open({ ...file, paths: ["a", "a/x", "b"], selection: [{ path: "a", dir: true }, { path: "b" }] });
  const index = popup.list.findIndex(row => row.label === "Delete"), id = "mi-" + index;
  const choices = popup.choices;
  assert.equal(choices.filter(row => row.icon === "trash").length, 1);
  assert.deepEqual(f.visuals.get(id).text, ["Delete", "Del"]);
  assert.match(f.visuals.get(id).tip, /Move to Trash\nShift \+ Delete/);
  f.shift(true);
  popup.render();
  assert.equal(popup.choices, choices);
  assert.deepEqual(f.visuals.get(id).text, ["Delete Permanently"]);
  assert.equal(f.visuals.get(id).color, "red");
  const oldFrameClick = f.clicks.get(id);
  f.shift(false);
  popup.render();
  assert.equal(f.visuals.get(id).color, "normal");
  assert.deepEqual(f.visuals.get(id).text, ["Delete", "Del"]);
  oldFrameClick({ modifiers: { shift: false } });
  assert.equal(f.asked.length, 0);
  assert.equal(f.requests[0].op, "trash");
  assert.deepEqual(Array.from(f.requests[0].paths), ["a", "b"]);
});

test("Shift-click, Shift+Enter and Shift+Delete all confirm the same outer selection", () => {
  for (const action of ["click", "enter", "delete"]) {
    const f = fixture(true);
    const selection = [{ path: "a", dir: true }, { path: "b", dir: false }];
    const popup = f.open({ ...file, paths: ["a", "a/x", "b"], selection, shift: true });
    const row = popup.choices.find(r => r.label === "Delete");
    const id = "mi-" + popup.list.indexOf(row);
    assert.equal(f.visuals.get(id).color, "red");
    const event = { modifiers: { shift: true } };
    if (action === "click") f.clicks.get(id)(event);
    else {
      if (action === "enter") popup.at = popup.choices.indexOf(row);
      if (action === "delete") f.press(action, { ...event, is_held: true });
      f.press(action, event);
    }
    assert.deepEqual(f.closed, ["test"]);
    assert.deepEqual(f.asked, [["/repo", undefined, selection]]);
    assert.deepEqual(f.requests, []);
  }
});

test("Shift held during menu loading updates the first frame for a single file", async () => {
  const f = fixture(true), popup = f.open(file);
  f.shift(true);
  f.reads[0]("{}");
  f.apps[0]("VS Code");
  await f.advance(32);
  popup.render();
  const id = "mi-" + popup.list.findIndex(r => r.icon === "trash");
  assert.equal(f.visuals.get(id).color, "red");
  f.clicks.get(id)({ modifiers: { shift: true } });
  assert.equal(f.asked[0][2][0].path, "LICENSE");
  assert.equal(f.requests.length, 0);
});

test("background, folder and file share groups without duplicate project actions", async () => {
  const f = fixture(true);
  f.warm();
  f.apps[0]("VS Code");
  f.reads[0]("{}");
  await f.advance(1);
  for (const target of [{ ...file, path: null, history: null }, folder, { ...file, diff: file.history }]) {
    const popup = f.open(target), names = labels(popup);
    const dir = !target.path || Boolean(target.dir);
    assert.equal(names.filter(l => l === "Open in VS Code").length, 1);
    assert.equal(popup.list.filter(row => row.section).length, 1);
    const open = ["Open in VS Code", "Open in Integrated Terminal"];
    assert.ok(!popup.list[1].rule);
    if (dir) {
      assert.deepEqual(names.slice(0, 5), ["New File…", "New Folder…", "Add Files…", ...open]);
      f.clicks.get("mi-1")({});
      assert.equal(f.dialogs.at(-1).into, target.path ?? "");
    } else {
      assert.deepEqual(names.slice(0, 2), open);
      assert.ok(!popup.list.some(row => row.label === "New File…" || row.label === "New Folder…"));
      const git = names.indexOf("Open Diff");
      assert.deepEqual(names.slice(git, git + 4), ["Open Diff", "Open History", "Git Blame", "Git Graph"]);
      assert.ok(popup.choices[git].rule);
      assert.ok(popup.choices.slice(git + 1, git + 4).every(r => !r.rule));
    }
    if (target.path) assert.deepEqual(names.slice(-5), ["Copy Path", "Copy Relative Path", "Rename…", "Duplicate", "Delete"]);
    else assert.deepEqual(names.slice(-2), ["Copy Path", "Copy Relative Path"]);
  }
});

test("Windows menus keep shared actions in order and offer creation only on directories", async () => {
  const f = fixture(true);
  f.warm();
  f.apps[0]("VS Code");
  f.reads[0]("{}");
  await f.advance(10);
  const root = "/repo", base = { root, repo: root, tab: "t", transfer: true };
  for (const [extra, into] of [[{}, ""], [{ path: "src/lib", dir: true }, "src/lib"], [{ path: "src/lib/a.js" }, "src/lib"]]) {
    const popup = f.open({ ...base, ...extra });
    const groups = [];
    for (const row of popup.list.slice(1)) {
      if (row.rule || !groups.length) groups.push([]);
      groups.at(-1).push(row.label);
    }
    const directory = !extra.path || extra.dir;
    assert.deepEqual(groups, [
      ...(directory ? [["New File…", "New Folder…", "Add Files…"]] : []),
      ["Open in VS Code", "Open in Integrated Terminal"],
      ["Git Graph"],
      ["Add to Agent…"],
      ...(extra.path ? [["Cut", "Copy"]] : []),
      ["Copy Path", "Copy Relative Path"],
      ...(extra.path ? [["Rename…", "Duplicate"], ["Delete"]] : []),
    ]);
    const run = label => popup.choices.find(r => r.label.startsWith(label)).act();
    if (directory) for (const action of ["New File", "New Folder"]) {
      run(action);
      assert.equal(f.dialogs.at(-1).into, into);
    }
    if (directory) {
      run("Add Files");
      assert.equal(f.requests.at(-1).to, into);
    }
    run("Open in Integrated Terminal");
    const destination = into ? root + "/" + into : root;
    assert.equal(f.terminals.at(-1), destination);
  }
});

test("background without a selection hides item actions and consumes their shortcuts", async () => {
  const f = fixture(true);
  f.warm();
  f.apps[0]("VS Code");
  f.reads[0]("{}");
  await f.advance(1);
  const popup = f.open({ root: "/repo", tab: "t", shift: true });
  assert.ok(popup.list.every(row => row.section || row.act));
  assert.ok(!popup.list.some(row => ["Cut", "Copy", "Rename…", "Duplicate", "Delete"].includes(row.label)));
  assert.equal(f.clicks.size, popup.choices.length);
  assert.ok(popup.list.find(row => row.label === "Copy Path").rule);
  f.press("up");
  assert.equal(popup.choices[popup.at].label, "Copy Relative Path");
  for (const key of ["x", "c"]) f.press(key, { modifiers: { control: true } });
  f.press("delete");
  f.press("delete", { modifiers: { shift: true } });
  assert.equal(f.stopped(), 4);
  assert.deepEqual([...f.asked, ...f.requests, ...f.closed], []);
});

test("background actions target the explicit selection, while paste and new still use the root", async () => {
  const f = fixture(true);
  f.warm();
  f.apps[0]("VS Code");
  f.reads[0]("{}");
  await f.advance(1);
  const base = { root: "/repo", tab: "t", transfer: true };
  const selected = ["src/one.js"], selection = [{ path: selected[0], dir: false }];
  const popup = f.open({ ...base, selected, selection });
  assert.ok(popup.list.some(r => r.section === "Selected · src/one.js"));
  for (const name of ["Rename…", "Duplicate", "Copy", "Delete", "New File…"])
    popup.choices.find(r => r.label === name).act();
  f.press("v", { modifiers: { control: true } });
  assert.equal(f.dialogs[0].path, selected[0]);
  assert.equal(f.dialogs[1].into, "");
  assert.deepEqual(f.requests.map(r => [r.op, r.from ?? r.to]), [["copy", selected[0]], ["clip", selected[0]],
    ["trash", selected[0]], ["paste", ""]]);
  const all = ["src", "src/one.js", "two.js"], outer = [{ path: "src", dir: true }, { path: "two.js" }];
  const many = f.open({ ...base, selected: all, selection: outer });
  for (const label of ["Rename…", "Duplicate"]) assert.ok(!many.list.some(row => row.label === label));
  for (const label of ["Cut", "Delete", "Copy Relative Path"]) many.choices.find(r => r.label === label).act();
  assert.deepEqual(f.requests.slice(-3).map(r => [r.op, Array.from(r.paths)]),
    [["cut", ["src", "two.js"]], ["trash", ["src", "two.js"]], ["copy-path", all]]);
  f.press("delete", { modifiers: { shift: true } });
  assert.deepEqual(f.asked, [["/repo", undefined, outer]]);
});

test("a cold file popup publishes its clickable rows once, in either probe order", async () => {
  for (const gitFirst of [true, false]) {
    const f = fixture();
    f.warm();
    const popup = f.open(file);
    assert.equal(f.reads.length, 1);
    assert.equal(f.apps.length, 1);
    const git = () => f.reads[0]("{}"), desktop = () => f.apps[0]("VS Code");
    (gitFirst ? git : desktop)();
    await f.advance(40);
    popup.render();
    assert.equal(f.clicks.size, 0);
    (gitFirst ? desktop : git)();
    await f.advance(40);
    popup.render();
    assert.equal(f.paints(), 1);
    assert.deepEqual(labels(popup).slice(0, 5), ["Open in VS Code", "Open in Integrated Terminal", "Open History", "Git Blame", "Git Graph"]);
    assert.equal(f.clicks.size, popup.choices.length);
  }
});

test("a warm folder menu opens synchronously and a refresh never moves Rename or its keyboard target", async () => {
  const f = fixture();
  f.warm();
  f.apps[0]("VS Code");
  f.reads[0]("{}");
  await f.advance(31000);
  const popup = f.open(folder);
  const before = labels(popup);
  assert.deepEqual(before.slice(0, 3), ["New File…", "New Folder…", "Open in VS Code"]);
  assert.ok(!before.includes("Find in Folder…"));
  const at = before.indexOf("Rename…");
  for (let i = 0; i < at; i++) f.press("down");
  const id = "mi-" + popup.list.indexOf(popup.choices[at]);
  f.reads[1](null);
  f.apps[1]("Another Editor");
  await f.advance(100);
  popup.render();
  assert.equal(f.paints(), at);
  assert.deepEqual(labels(popup), before);
  assert.equal(popup.at, at);
  f.press("enter");
  f.clicks.get(id)();
  assert.deepEqual(f.dialogs.map(d => d.path), ["themes", "themes"]);
  const next = f.open(file);
  assert.equal(labels(next)[0], "Open in Another Editor");
  assert.ok(!labels(next).includes("Git Graph"));
  assert.equal(next.list[0].section, "LICENSE");
});

test("a slow probe cannot insert actions after the deadline or hide them on the next open", async () => {
  const f = fixture();
  const popup = f.open(file);
  f.reads[0]("{}");
  await f.advance(500);
  const before = labels(popup);
  assert.deepEqual(before.slice(0, 2), ["Open in Integrated Terminal", "Open History"]);
  f.apps[0]("VS Code");
  await f.advance(1000);
  assert.deepEqual(labels(popup), before);
  assert.equal(f.paints(), 1);
  assert.ok(labels(f.open(file)).includes("Open in VS Code"));
});

test("Escape closes a cold popup without running the first action", () => {
  const f = fixture();
  f.open(file);
  f.press("enter");
  assert.deepEqual(f.closed, []);
  f.press("escape");
  assert.deepEqual(f.closed, ["test"]);
  assert.equal(f.clicks.size, 0);
});

test("a missing window during startup does not cache an empty list of desktop apps", async () => {
  const f = fixture();
  f.warm();
  f.apps[0](null);
  f.reads[0]("{}");
  await f.advance(20);
  f.warm();
  assert.equal(f.reads.length, 1);
  assert.equal(f.apps.length, 2);
  f.apps[1]("VS Code");
  await f.advance(20);
  assert.ok(labels(f.open(folder)).includes("Open in VS Code"));
});

test("multi-select skips probes and a remote folder never inherits local desktop actions", async () => {
  const f = fixture();
  const multi = f.open({ ...file, paths: ["LICENSE", "themes"] });
  assert.ok(labels(multi).includes("Copy Relative Path"));
  assert.equal(f.reads.length + f.apps.length, 0);
  f.warm();
  f.apps[0]("VS Code");
  f.reads[0]("{}");
  await f.advance(1);
  const remote = f.open({ ...folder, on: "server" });
  assert.ok(!labels(remote).includes("Open in VS Code"));
  assert.ok(labels(remote).includes("Git Graph"));
});

function windowsApps({ code = true, obsidian = true, wsl = false, guestCode = false, apps, folder = "C:\\AppData" } = {}) {
  const commands = [];
  const config = functionsFrom(source("app-config"), {}, ["config", "defaults", "labels"]);
  const external = functionsFrom(source("external-apps"), {
    ...config, settings: () => ({ wsl }), appHome: () => "C:/app", window: () => ({ platform: "windows" }),
    async readTextFile(path) {
      if (apps && path.endsWith("external-apps.json")) return JSON.stringify({ apps });
      if (path === folder + "\\obsidian\\obsidian.json")
        return JSON.stringify({ vaults: { myNotes: { path: "D:\\Notes" } } });
      return null;
    },
    async exec(name, args) {
      commands.push([name, ...args]);
      if (name === "sh") return { code: guestCode ? 0 : 1 };
      if (name === "where.exe") return { code: code ? 0 : 1 };
      if (name === "reg.exe") return { code: obsidian ? 0 : 1 };
      if (name === "cmd.exe") return { code: 0, stdout: "APPDATA=" + folder + "\r\n" };
      if (name === "powershell.exe") return { code: 0, stdout: folder };
      throw new Error(name);
    },
  }, ["load", "choices"]);
  return { commands, load: external.load,
    ids: (state, path) => Array.from(external.choices(state, { path }), x => x.id) };
}

test("Windows presets probe PATH and the protocol without starting PowerShell or a desktop app", async () => {
  const f = windowsApps();
  const state = await f.load();
  assert.deepEqual(f.commands, [
    ["where.exe", "/q", "$PATH:code"],
    ["reg.exe", "query", "HKCR\\obsidian\\shell\\open\\command"],
    ["cmd.exe", "/d", "/c", "set", "APPDATA"],
  ]);
  assert.deepEqual(f.ids(state, "D:/Notes/日记.md"), ["vscode", "obsidian", "default", "reveal"]);
  assert.deepEqual(f.ids(state, "/home/repo/LICENSE"), ["vscode", "default", "reveal"]);
  const absent = windowsApps({ code: false, obsidian: false });
  assert.deepEqual(absent.ids(await absent.load(), "D:/Notes/test.md"), ["default", "reveal"]);
  assert.equal(absent.commands.length, 2);
});

test("WSL checks the guest launcher first and only previews a verified editor", async () => {
  for (const guestCode of [true, false]) {
    const f = windowsApps({ wsl: true, guestCode, code: false });
    const previews = [];
    const state = await f.load(null, preview => previews.push(preview));
    assert.equal(f.commands[0][0], "sh");
    assert.equal(f.commands.some(c => c[0] === "where.exe"), !guestCode);
    assert.equal(previews.length, 1);
    assert.deepEqual(f.ids(previews[0], "/home/a"), f.ids(state, "/home/a"));
    assert.equal(f.ids(state, "/home/a").includes("vscode"), guestCode);
  }
  const disabled = windowsApps({ apps: [] });
  const state = await disabled.load(null, () => assert.fail("disabled editor must not be previewed"));
  assert.deepEqual(disabled.ids(state, "C:/repo"), ["default", "reveal"]);
  assert.deepEqual(disabled.commands, []);
  const fallback = windowsApps({ wsl: true });
  assert.ok(fallback.ids(await fallback.load(), "/home/a").includes("vscode"));
});

test("Windows vault lookup keeps the UTF-8 fallback for non-ASCII profile paths", async () => {
  const f = windowsApps({ folder: "C:\\Users\\测试 用户\\AppData\\Roaming" });
  const state = await f.load();
  assert.equal(f.commands.at(-1)[0], "powershell.exe");
  assert.ok(f.ids(state, "D:/Notes/test.md").includes("obsidian"));
});

test("local files and folders attach ordered absolute paths without reading or copying contents", () => {
  const sent = [], notices = [];
  const ops = { ...functionsFrom(source("ops"), {}, ["under", "base", "parent"]),
    canShare: () => false, canTrash: () => false };
  const { rows } = functionsFrom(source("menu"), {
    external: { choices: () => [] }, ops, notify: note => notices.push(note.title),
    openOverlay: spec => sent.push(JSON.parse(JSON.stringify(spec.props.agentMessage.attachments))),
  }, ["rows"]);
  const add = m => rows(m).find(r => r.label === "Add to Agent…");
  assert.equal(add({ ...folder, on: "remote" }), undefined);
  add(folder).act();
  add({ ...file, root: "/" }).act();
  const multi = { ...folder, paths: ["src", "src/tests", "src/test.js"], directories: ["src", "src/tests"],
    selection: [{ path: "src", dir: true }] };
  add(multi).act();
  add({ root: "/repo", selected: multi.paths, directories: multi.directories, selection: multi.selection }).act();
  assert.deepEqual(sent[0], [{ label: "themes/", source: "Folder · /repo/themes" }]);
  assert.deepEqual(sent[1], [{ label: "LICENSE", source: "File · /LICENSE" }]);
  assert.deepEqual(sent[2].map(a => a.source), ["Folder · /repo/src", "Folder · /repo/src/tests", "File · /repo/src/test.js"]);
  assert.deepEqual(sent[3], sent[2]);
  add({ ...multi, paths: Array.from({ length: 2000 }, (_, i) => "src/file-" + i) }).act();
  assert.equal(sent.length, 4);
  assert.match(notices[0], /12,000/);
});
