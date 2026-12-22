import assert from "node:assert/strict";
import test from "node:test";
import { view } from "./mod-view.mjs";
import * as projects from "../mods/loopy-projects/tree.js";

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
