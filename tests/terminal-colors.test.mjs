import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { functionsFrom, view } from "./mod-view.mjs";

const file = (name, mod = "loopy-projects") => new URL("../mods/" + mod + "/" + name + ".js", import.meta.url);
const theme = { ansi6: "#56adbc", ansi14: "#66d9ef", ansi4: "#6a7ec8", ansi12: "#819aff",
  ansi1: "#c4265e", ansi9: "#f92672", foreground: "#ffffff", blocked: "#ff8800", muted: "#bbbbbb" };

function host(services = {}) {
  const store = new Map(), opened = [], closed = [], ids = new Map(), labels = new Map(), pictures = [];
  const commands = [];
  const current = [{ pane: "one", terminal: "t1", tab: "a", name: "bash", focused: true },
    { pane: "two", terminal: "t2", tab: "a", name: "bash" }];
  const settings = { dark: true, wsl: "Ubuntu" };
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {} };
  function element() {
    const state = {};
    const el = new Proxy(state, { get: (_, method) => (...args) => {
      if (method === "when" && args[0]) args[1](el);
      if (method === "id") ids.set(args[0], state);
      if (method === "child" && typeof args[0] === "string") labels.set(args[0], state);
      if (method === "on_mouse_down") state[args[0]] = args[1];
      else state[method] = args[0];
      return el;
    } });
    return el;
  }
  const api = {
    settings: () => settings, theme: () => theme, shared: key => store.get(key),
    setShared: (key, value) => store.set(key, value), panes: () => current,
    agents: () => [{ address: "build/t1" }], terminals: () => [
      { address: "helper", state: "live" },
      { address: "t2", parent: "helper", labels: { "herdr.right-click": "program" } },
    ],
    openOverlay: spec => opened.push(spec), closeOverlay: id => closed.push(id),
    run: (action, args) => commands.push([action, { ...args }]),
    keys: () => [], window: () => ({}), formatShortcut: () => "",
    h_flex: element, v_flex: element, div: element, icon: element, svg: element,
    image(path) { pictures.push(path); return element(); },
    ...services,
  };
  const colors = functionsFrom(file("terminal-colors"), api, ["terminalColors", "openTerminalColors"]);
  const { PALETTE } = functionsFrom(file("spaces"), {}, ["PALETTE"]);
  const { startTerminal } = functionsFrom(file("launch"), api, ["startTerminal"]);
  const { TerminalColorMenu } = functionsFrom(file("menu"), { ...api, ...colors, PALETTE, startTerminal }, ["TerminalColorMenu"]);
  const popup = props => new TerminalColorMenu({ ...props, overlay: 1 }, cx);
  const menu = terminal => popup({ tab: "session", target: { terminal, pane: current.find(p => p.terminal === terminal)?.pane } });
  return { store, current, settings, opened, closed, cx, ids, labels, pictures, menu, popup, commands,
    api: { ...api, ...colors, TerminalColorMenu },
    read: () => colors.terminalColors(theme) };
}

test("two shells with the same title, a remote agent and a child have separate persistent colors", () => {
  const { store, settings, current, read, menu } = host();
  store.set("space.colors", { p: "ansi4" });
  menu("t1").chooseColor("ansi4");
  menu("t2").chooseColor("ansi1");
  menu("build/t1").chooseColor("ansi6");
  menu("helper").chooseColor("ansi1");
  current[0].name = "new title";
  current[0].tab = "moved";
  assert.equal(read().color("t1"), theme.ansi12);
  assert.equal(read().color("t2"), theme.ansi9);
  assert.equal(read().color("build/t1"), theme.ansi14);
  assert.equal(read().color("helper"), theme.ansi9);
  settings.wsl = null;
  assert.equal(read().color("t1"), null);
  menu("t1").chooseColor("ansi6");
  settings.wsl = "Ubuntu";
  settings.dark = false;
  assert.equal(read().color("t1"), theme.ansi4);
  menu("t1").chooseColor(null);
  assert.equal(read().color("t1"), null);
  assert.equal(read().color("t2"), theme.ansi1);
  assert.deepEqual(store.get("space.colors"), { p: "ansi4" });
});

test("Color is immediately below Rename and only expands when selected", () => {
  const { menu, commands, current, ids, labels, cx } = host();
  const popup = menu("t2");
  popup.render(theme);
  assert.deepEqual([...labels.keys()], ["Rename", "Color"]);
  assert.ok(!ids.has("ansi4"));
  ids.get("item-1").on_click({}, cx);
  popup.render(theme);
  assert.ok(ids.has("ansi4"));
  ids.get("terminal-color-menu").on_key_down({ key: "escape" }, cx);
  assert.equal(popup.colors, false);
  ids.get("item-0").on_click({}, cx);
  assert.deepEqual(commands, [["pane.rename", { pane: "two" }]]);
  const stale = menu("t2");
  current[1].terminal = "t3";
  stale.items()[0].click();
  assert.equal(commands.length, 1);
  const helper = menu("helper");
  assert.deepEqual(Array.from(helper.items(), item => item.label), ["Color"]);
  assert.equal(helper.colors, true);
});

test("the compact palette targets the clicked session, supports reset and ignores closed sessions", () => {
  const { menu, current, ids, closed, read, cx } = host();
  const expand = () => {
    const popup = menu("t2");
    popup.render(theme);
    ids.get("item-1").on_click({}, cx);
    popup.render(theme);
  };
  expand();
  ids.get("ansi4").on_click();
  assert.equal(read().color("t2"), theme.ansi12);
  assert.equal(read().color("t1"), null);
  expand();
  ids.get("reset-color").on_click();
  assert.equal(read().color("t2"), null);
  menu("t2").render(theme);
  const key = ids.get("terminal-color-menu").on_key_down;
  key({ key: "down" }, cx);
  key({ key: "enter" }, cx);
  key({ key: "right" }, cx);
  key({ key: "enter" }, cx);
  assert.equal(read().color("t2"), theme.ansi14);
  const stale = menu("t2");
  current.pop();
  stale.chooseColor("ansi1");
  assert.equal(read().color("t2"), theme.ansi14);
  menu("t1").chooseColor("ansi1");
  assert.equal(read().color("t2"), null);
  assert.equal(closed.length, 5);
});

test("sidebar sessions show the color and navigate without a context menu, pane headers keep the picker", () => {
  const { api, menu, read, ids, cx, labels, pictures, opened, commands } = host();
  const { jump } = functionsFrom(file("tree"), {}, ["jump"]);
  const panel = view(file("main"), { ...api, jump, titles: { blocked: "Needs you" } });
  panel.width = 235;
  menu("t2").chooseColor("ansi4");
  const node = { address: "t2", pane: "two", key: "terminal-t2", label: "Coding", children: [], status: "blocked",
    isAgent: true, program: { icon: "icons/codex.svg", key: "codex", tint: true } };
  panel.session(theme, node, 1, false, read().color(node.address));
  assert.equal(labels.get("Coding").text_color, theme.ansi12);
  assert.equal(labels.get("!").text_color, theme.blocked);
  assert.deepEqual(pictures, ["icons/codex.svg"]);
  panel.session(theme, { address: "t1", pane: "one", key: "terminal-t1", label: "Shell", children: [] }, 1, false);
  for (const id of ["terminal-t1", "terminal-t2"]) {
    assert.equal(ids.get(id).right, undefined);
    ids.get(id).on_click();
  }
  assert.deepEqual(commands, [["pane.focus", { pane: "one" }], ["pane.focus", { pane: "two" }]]);
  assert.equal(opened.length, 0);
  const header = view(file("pane-header", "git-diff"), api);
  header.init({ pane: "two" });
  header.render();
  assert.equal(labels.get("bash").text_color, theme.ansi12);
  ids.get("loopy-pane-two").right({}, cx);
  assert.deepEqual(opened.map(p => [p.mod, p.props.target.terminal, p.props.target.pane, p.props.expanded]),
    [["loopy-projects", "t2", "two", false]]);
});

test("the terminal body keeps pane actions and right-click routing for the clicked terminal", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  assert.equal(layout.terminal_menu, "loopy-projects");
  const { api, popup, commands, cx } = host();
  const props = { tab: "pane", target: { terminal: "helper", pane: "block-id" } };
  const body = view(file("main"), { ...api, props: () => props });
  body.init({}, cx);
  assert.deepEqual(Array.from(body.overlay.items(), i => i.label), ["Color", "Send right-clicks to pane"]);
  body.overlay.items()[1].click();
  const rows = popup({ tab: "pane", target: { terminal: "t2", pane: "two" } }).items();
  assert.deepEqual(Array.from(rows, i => i.label), ["Rename", "Color", "Split right", "Split down", "Zoom",
    "Use Herdr right-click menu", "Send back to helper", "Close pane"]);
  rows[2].click();
  rows[4].click();
  rows[5].click();
  rows[6].click();
  rows[7].click();
  assert.deepEqual(commands, [
    ["terminal.right_click", { terminal: "helper", to: "program" }],
    ["pane.split", { direction: "right", pane: "two" }],
    ["pane.zoom", { pane: "two" }],
    ["terminal.right_click", { terminal: "t2", to: "menu" }],
    ["terminal.park", { terminal: "t2" }],
    ["pane.close", { pane: "two" }],
  ]);
});

function selectedTerminal(rows, start, end) {
  const term = { address: "t2", state: "live", pid: 45, created_ms: 100, selection: { start, end } };
  const warnings = [], reads = [];
  const h = host({
    terminals: () => [{ ...term, address: "t1" }, term],
    notify: n => warnings.push(n.title),
    terminalRows: (id, first, count) => {
      reads.push([id, first, count]);
      return rows && { total: rows.length, rows: rows.slice(first, first + count) };
    },
  });
  const open = () => h.popup({ tab: "pane", target: { terminal: term.address, pane: "two" } });
  return { ...h, term, warnings, reads, open };
}

const row = (text, wrapped = false) => ({ wrapped, cells: [...text].map(c =>
  ({ text: c === "_" ? "" : c, wide: /[中文🙂]/u.test(c) })) });
const at = (row, col) => ({ row, col });

test("Add to Agent reads only the clicked selection and opens an editable draft", () => {
  const f = selectedTerminal([row("outside"), row("A中b__c_", true), row("🙂d__"), row("_文eF"), row("outside")],
    at(3, 3), at(1, 2));
  f.current[1].name = "Tests";
  const menu = f.open();
  menu.render(theme);
  assert.deepEqual(Array.from(menu.items().slice(0, 3), i => i.label), ["Add to Agent…", "Rename", "Color"]);
  assert.deepEqual(f.reads, []);
  f.ids.get("item-0").on_click({}, f.cx);
  assert.deepEqual(f.reads, [["t2", 1, 3]]);
  assert.deepEqual(f.closed, [1]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.opened)), [{
    mod: "loopy-sessions", kind: "dialog", width: 520, modal: true,
    props: { agentMessage: { attachments: [{ label: "Tests · t2", text: "中b  c🙂d\n 文e", source: "Terminal · Tests · t2" }] } },
  }]);
  assert.equal(f.store.size, 0);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.warnings, []);
});

test("selected terminal rows span bounded chunks, preserve wide endpoints and support Enter", () => {
  const f = selectedTerminal([row("A中b"), ...Array(127).fill(row("x", true)), row("🙂b")], at(0, 3), at(128, 0));
  const menu = f.open();
  menu.render(theme);
  f.ids.get("terminal-color-menu").on_key_down({ key: "enter" }, f.cx);
  assert.deepEqual(f.reads, [["t2", 0, 128], ["t2", 128, 1]]);
  assert.equal(f.opened[0].props.agentMessage.attachments[0].text, "b\n" + "x".repeat(127) + "🙂");
  assert.deepEqual(f.commands, []);
});

test("the draft action is local, selection-only and cannot follow a changed terminal or selection", () => {
  const f = selectedTerminal([row("abcd")], at(0, 2), at(0, 1));
  const offers = menu => menu.items().some(i => i.label === "Add to Agent…");
  assert.ok(!offers(f.menu("t2")));
  assert.ok(!offers(f.popup({ tab: "tab", target: { terminal: "t2", id: "a" } })));
  for (const change of [
    () => f.term.pid++, () => f.term.created_ms++, () => f.settings.wsl = null,
    () => f.term.selection.end.col++, () => f.current[1].terminal = "t4", () => f.term.selection = null,
  ]) {
    const menu = f.open();
    change();
    menu.items()[0].click();
  }
  assert.ok(!offers(f.open()));
  f.term.address = "remote/t2";
  f.term.selection = { start: at(0, 0), end: at(0, 3) };
  assert.ok(!offers(f.open()));
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.commands, []);
});

test("empty, detached, incomplete and oversized selections never become partial drafts", () => {
  for (const [rows, end, warning] of [
    [[row(" __")], at(0, 2), /some text/],
    [null, at(0, 0), /changed/],
    [[row("x")], at(1, 0), /changed/],
    [[row("x")], at(0, 8), /changed/],
    [[row("x".repeat(12001))], at(0, 12000), /12,000/],
    [[], at(12001, 0), /12,000/],
  ]) {
    const f = selectedTerminal(rows, at(0, 0), end);
    f.open().items()[0].click();
    assert.equal(f.opened.length, 0);
    assert.match(f.warnings[0], warning);
  }
});

test("the longest permitted selection fits the draft and the helper menu keeps its height", () => {
  const f = selectedTerminal(Array(150).fill(row("s".repeat(80), true)), at(0, 0), at(149, 79));
  f.term.parent = "t1";
  const menu = f.open();
  menu.render(theme);
  const full = menu.items();
  const height = f.ids.get("item-0").h;
  full.find(i => i.label === "Color").click();
  menu.render(theme);
  assert.equal(f.ids.get("item-0").h, height);
  const { overlay } = JSON.parse(readFileSync(new URL("../mods/loopy-projects/mod.json", import.meta.url)));
  assert.ok(full.length * height + 10 + 9 + 33 <= overlay.height);
  full[0].click();
  assert.equal(f.opened[0].props.agentMessage.attachments[0].text, "s".repeat(12000));
});

test("only a single-terminal tab adds Color after Rename, retaining tab-level commands", () => {
  const { api, popup, current, commands, opened, read } = host();
  const { openTabMenu } = functionsFrom(file("tabs", "git-diff"), api, ["openTabMenu"]);
  openTabMenu("a", "space");
  openTabMenu("editor", "space");
  current[1].tab = "b";
  openTabMenu("b", "space");
  assert.deepEqual(opened.map(o => o.mod), ["menu", "menu", "loopy-projects"]);
  const tab = popup(opened[2].props);
  const rows = tab.items();
  assert.deepEqual(Array.from(rows, i => i.label), ["Rename", "Color", "New tab", "Close"]);
  rows[0].click();
  rows[2].click();
  rows[3].click();
  assert.deepEqual(commands, [["tab.rename", { id: "b" }], ["tab.new", { space: "space" }], ["tab.close", { id: "b" }]]);
  tab.chooseColor("ansi1");
  assert.equal(read().color("t2"), theme.ansi9);
  assert.equal(read().color("t1"), null);
});

test("single-terminal tabs share the color, splits and editor-only tabs stay neutral", () => {
  assert.equal(readFileSync(file("terminal-colors"), "utf8"), readFileSync(file("terminal-colors", "git-diff"), "utf8"));
  const { api, menu, current } = host();
  const { tabColors } = functionsFrom(file("tabs", "git-diff"), api, ["tabColors"]);
  menu("t1").chooseColor("ansi4");
  menu("t2").chooseColor("ansi1");
  assert.equal(tabColors(theme, current).get("a"), null);
  current[1].tab = "b";
  const colors = tabColors(theme, [...current, { tab: "b", mod: "git-diff" }, { tab: "c", mod: "file-editor" }]);
  assert.equal(colors.get("a"), theme.ansi12);
  assert.equal(colors.get("b"), theme.ansi9);
  assert.equal(colors.has("c"), false);
});

test("the active tab mark follows the selected terminal without assigning a split-wide color", () => {
  const { api, menu, current } = host();
  const { tabColors } = functionsFrom(file("tabs", "git-diff"), api, ["tabColors"]);
  const palette = { ...theme, accent: "#66d9ef" };
  const [first, second] = current;
  const mark = pane => tabColors(palette, current, pane).get("a");
  assert.equal(mark(first), palette.accent);
  menu("t1").chooseColor("ansi4");
  menu("t2").chooseColor("ansi1");
  assert.equal(mark(first), theme.ansi12);
  assert.equal(mark(second), theme.ansi9);
  assert.equal(mark(), null);
  const editor = { tab: "a", mod: "file-editor" };
  assert.equal(tabColors(palette, [first, editor], editor).has("a"), false);
  assert.equal(tabColors(palette, [first, editor], first).get("a"), theme.ansi12);
});
