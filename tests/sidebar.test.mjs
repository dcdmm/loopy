import assert from "node:assert/strict";
import test from "node:test";
import { view } from "./mod-view.mjs";
import * as projects from "../mods/loopy-projects/tree.js";
import * as search from "../mods/project-search/search.js";

const theme = { accent: "#66d9ef", list_selection: "#414339", hover: "#3e3d32", blocked: "#fd971f" };
const cx = { notify() {}, stop_propagation() {} };

// Record layout and handlers without running the desktop host or any workers.
function sidebar(mod, host) {
  const ids = new Map(), nodes = new WeakMap();
  function element() {
    const node = { children: [] };
    const el = new Proxy(node, { get: (_, method) => (value, fn) => {
      if (method === "id") ids.set(value, node);
      if (method === "when") { if (value) fn(el); }
      else if (method === "child") node.children.push(nodes.get(value) ?? value);
      else if (method === "children") node.children.push(...value.map(item => nodes.get(item) ?? item));
      else if (method === "on_mouse_down") node[value] = fn;
      else node[method] = value ?? true;
      return el;
    } });
    nodes.set(el, node);
    return el;
  }
  const panel = view(new URL("../mods/" + mod + "/main.js", import.meta.url), {
    div: element, v_flex: element, h_flex: element, icon: element, svg: element,
    Input: { new: element }, image: element, ...host,
  });
  return { panel, ids, node: el => nodes.get(el) };
}

function selected(row) {
  assert.equal(row.bg, theme.list_selection);
  assert.ok(row.children.some(c => c.w === 2 && c.bg === theme.accent && c.left === 0 && c.absolute));
}

test("Projects keeps status and pin slots stable while cycling into a folded project", () => {
  const actions = [];
  const { panel, node, ids } = sidebar("loopy-projects", {
    ...projects, run: (name, args) => actions.push([name, args.terminal]),
  });
  const first = { key: "a", address: "one", reported: true, label: "First", active: true, status: "blocked", children: [] };
  const parent = { key: "project-b", space: { id: "b" } };
  const next = { key: "b", address: "two", status: "blocked", owner: parent.space, parent };
  Object.assign(panel, { sessions: [first, next], focus: first, width: 300, folds: new Map([[parent.key, true]]),
    list: { folded: new Set(), save() {} } });
  assert.equal(node(panel.heading(theme)).h, 32);
  const draw = () => node(panel.session(theme, first, 1, false));
  const row = draw();
  selected(row);
  assert.equal(row.h, 26);
  assert.equal(row.children.at(-2).w, 16);
  assert.ok(row.children.at(-1).children.includes("Needs you"));
  row.on_hover(true, cx);
  assert.equal(draw().children.at(-2), ids.get("pin-a"));
  ids.get("pin-a").on_click({}, cx);
  panel.width = 260;
  assert.ok(!draw().children.at(-1).children.includes("Needs you"));
  ids.get("waiting").on_click({}, cx);
  assert.equal(panel.folded(parent), false);
  assert.deepEqual(actions, [["terminal.pin", "one"], ["terminal.peek", "two"]]);
});

function searchPanel() {
  const ops = { base: path => path.split("/").pop(), parent: path => path.slice(0, path.lastIndexOf("/")),
    under: (root, path) => root + "/" + path };
  const ui = sidebar("project-search", { search, ops, settings: () => ({}), isLight: () => false });
  const field = text => ({ value: () => text, set_value(value) { text = value; }, focus() {} });
  Object.assign(ui.panel, { bare: true, ctx: { key: "test" }, limit: 100, folded: new Set(), opt: { replacing: true },
    query: field("status"), to: field("state"), include: field("src"), exclude: field("*.test.js"), keep() {} });
  return ui;
}

test("Search keeps the line column and replacement slot fixed on hover", () => {
  const { panel, ids } = searchPanel();
  const path = "src/features/sidebar/main.js";
  const matches = [9, 123456].map(line => ({ id: String(line), line, start: 0, end: 6, hit: "status", body: "status", lead: 0, to: "state" }));
  panel.result = { files: [{ path, matches }], count: 2, root: "/repo", want: panel.want(), o: panel.options() };
  panel.cursor = "9";
  panel.list(theme);
  const file = ids.get("ps-f-" + path);
  assert.equal(file.tooltip, path);
  assert.ok(file.children.some(c => c.text_ellipsis_middle));
  assert.ok(file.children.some(c => c.text_ellipsis_start));
  const line = key => ids.get("ps-m-" + key).children.find(n => n.text_right);
  assert.equal(line("9").w, 48);
  assert.equal(line("123456").w, 48);
  const row = ids.get("ps-m-9");
  selected(row);
  assert.equal(row.h, 26);
  assert.equal(row.children.at(-1).w, 41);
  row.on_hover(true, cx);
  panel.list(theme);
  assert.equal(line("9").w, 48);
  assert.deepEqual(line("9").children, ["9"]);
  assert.ok(ids.has("ps-r-9") && ids.has("ps-x-9"));
  assert.equal(ids.get("ps-f-" + path).children.at(-1).w, 41);
});

function longSearch() {
  const ui = searchPanel(), { panel, ids, node } = ui;
  const jumps = [];
  panel.scroll = {
    y: 0, height: 520, offset() { return { y: this.y }; },
    viewport_size() { return { height: this.height }; },
    content_size() { return { height: 2638 }; },
    scroll_to_item(index) { jumps.push(index); },
  };
  const files = Array.from({ length: 40 }, (_, i) => ({
    path: "src/" + i + ".js",
    matches: Array.from({ length: 20 }, (_, j) => ({ id: i + "-" + j, line: !i && !j ? 100000 : j + 1,
      start: 0, end: 6, hit: "status", body: "status", lead: 0, to: "state" })),
  }));
  panel.revision = 0;
  panel.take({ files, count: 800 }, { root: "/repo", want: panel.want(), o: panel.options() });
  const draw = () => { ids.clear(); return node(panel.list(theme)); };
  return { ...ui, files, jumps, draw };
}

test("search keeps the loaded page height and line gutter while drawing only buffered rows", () => {
  const { panel, ids, draw } = longSearch();
  const height = list => list.children.reduce((sum, child) => sum + child.h, 0);
  const first = draw();
  assert.ok(first.children.length < 50);
  assert.equal(height(first), 100 * 26 + 28);
  assert.ok(ids.has("ps-more"));
  assert.ok(!ids.has("ps-m-4-1"));
  const timers = [];
  let notices = 0;
  const events = { timer: { after(ms, fn) { timers.push(fn); } }, notify() { notices++; } };
  first.on_scroll_wheel({}, events);
  first.on_mouse_move({ pressed_button: "left" }, events);
  assert.equal(timers.length, 1);
  panel.scroll.y = 2100;
  timers.pop()(events);
  assert.equal(notices, 1);
  const later = draw();
  assert.equal(height(later), height(first));
  assert.equal(ids.has("ps-m-0-0"), false);
  const row = ids.get("ps-m-4-1");
  assert.equal(row.children.find(child => child.text_right).w, 48);
  row.on_hover(true, cx);
  draw();
  assert.ok(ids.has("ps-r-4-1"));
  assert.ok(ids.has("ps-x-4-1"));
  panel.reach(events);
  panel.reach(events);
  assert.equal(panel.limit, 200);
  assert.equal(height(draw()), 200 * 26 + 28);
});

test("search jumps, folding and dismissals use the right child across spacers and mixed row heights", () => {
  const { panel, ids, draw, files, jumps } = longSearch();
  panel.bare = false;
  panel.show("39-19");
  const last = draw();
  assert.equal(panel.limit, 900);
  assert.equal(last.children[jumps.pop()], ids.get("ps-m-39-19"));
  assert.equal(last.children.reduce((sum, row) => sum + row.h, 0), 40 * 28 + 800 * 24);
  assert.equal(ids.has("ps-more"), false);
  const positions = panel.rows();
  assert.equal(panel.rows(), positions);
  panel.fold(files[39], true);
  assert.equal(panel.rows().length, 820);
  panel.fold(files[39], false);
  panel.dismiss(files[39], files[39].matches[19]);
  assert.equal(panel.rows().length, 839);
  assert.equal(panel.cursor, "39-18");
  panel.scroll.y = 19999;
  panel.show("0-0");
  assert.equal(draw().children[jumps.pop()], ids.get("ps-m-0-0"));
  panel.folded = new Set(files.map(f => f.path));
  assert.equal(panel.rows().length, 40);
  panel.bare = true;
  assert.equal(panel.rows().at(-1).bottom, 40 * 26);
  panel.take({ files: [], count: 0 }, {});
  assert.equal(draw().children.length, 0);
  assert.equal(panel.visible, null);
});

test("a collapsed scope stays visible and effective until explicitly cleared", () => {
  const { panel, ids } = searchPanel();
  let searches = 0;
  panel.go = () => searches++;
  assert.equal(panel.options().include, ""); // closed filters from older versions
  panel.toggleFilters(cx);
  panel.opt.ignored = true;
  const want = panel.want();
  panel.toggleFilters(cx);
  assert.equal(panel.want(), want);
  assert.equal(searches, 1);
  panel.form(theme);
  assert.equal(ids.get("ps-scope").tooltip, "Include src · Exclude *.test.js · Include ignored");
  ids.get("ps-clear-filters").on_click({}, cx);
  assert.equal(searches, 2);
  assert.equal(panel.options().include, "");
  assert.equal(panel.options().exclude, "");
  assert.equal(panel.options().ignored, false);
  assert.equal(panel.query.value(), "status");
});
