import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const ops = functionsFrom(source("ops"), {}, ["under", "parent", "base", "within"]);
const { rowWindow, ROW, TREE_PAD } = functionsFrom(source("main"), { View: class {} }, ["rowWindow", "ROW", "TREE_PAD"]);

function tree() {
  const drawn = new Map(), jumps = [];
  const scroll = {
    y: 0, height: 560,
    offset() { return { y: this.y }; },
    viewport_size() { return { height: this.height }; },
    scroll_to_item(i) { jumps.push(i); },
  };
  // Record only direct row geometry, handlers and drag payloads.
  const element = () => {
    const handlers = {};
    const el = new Proxy(handlers, { get: (node, method) => (...args) => {
      if (method === "id") drawn.set(args[0], node);
      if (method === "h") node.height = args[0];
      if (method === "height") return node.height;
      if (method === "drag_paths") node.paths = args[0];
      if (method === "on_drop") node.drop = args[0];
      if (method === "on_mouse_down") node[args[0]] = args[1];
      return el;
    } });
    return el;
  };
  const panel = view(source("main"), { ops, h_flex: element, div: element, svg: element, fileIcon() {} });
  const dirs = Array.from({ length: 10 }, (_, i) => ({ name: `d${i}`, dir: true }));
  const entries = new Map([["", dirs]]);
  for (const d of dirs) entries.set(d.name, Array.from({ length: 440 }, (_, i) => ({ name: `${i}.txt` })));
  Object.assign(panel, {
    root: "/demo", scroll, entries, folders: new Set(dirs.map(d => d.name)),
    selection: new Set(), nestedGit: new Map(), tree: [],
  });
  const git = { changed: {}, marks: {}, ignored: new Set() };
  function draw() {
    drawn.clear();
    return panel.rows("", 0, [], {}, { git });
  }
  return { panel, scroll, drawn, draw, jumps };
}

test("virtual rows cover the viewport after a jump, resize, collapse or reveal", () => {
  for (const n of [0, 1, 27, 50, 450, 5000]) {
    for (const h of [0, 83, 674.4, 1350]) for (const y of [0, 88.3, 1920, 37112.2, 140000]) {
      const scroll = { viewport_size: () => ({ height: h }), offset: () => ({ y }) };
      const { start, end } = rowWindow(n, scroll);
      const top = Math.min(Math.max(y - TREE_PAD, 0), Math.max(0, n * ROW - h));
      assert.ok(start >= 0 && end <= n && start <= end);
      assert.ok(start <= Math.floor(top / ROW));
      assert.ok(end >= Math.min(n, Math.ceil((top + h) / ROW)));
      if (n) {
        const jump = rowWindow(n, scroll, n - 1);
        assert.equal(jump.end, n);
        assert.equal(rowWindow(n, scroll, 0).start, 0);
      }
    }
  }
});

test("a 4,410-row tree builds only nearby elements and preserves drag, drop and menu targets", () => {
  const { panel, scroll, drawn, draw } = tree();
  const first = draw();
  const paths = panel.tree;
  assert.equal(paths.length, 4410);
  assert.ok(first.length < 50);
  assert.equal(drawn.get("file-d0").height, 26);
  assert.equal(drawn.get("file-d0/0.txt").height, ROW);
  assert.equal(first.at(-1).height(), (paths.length - panel.visibleRows.end) * ROW);
  scroll.y = ROW * 2210;
  const middle = draw();
  assert.equal(paths, panel.tree);
  assert.ok(middle.length < 60);
  assert.equal(middle[0].height(), panel.visibleRows.start * ROW);
  const path = paths[2210];
  const item = drawn.get("file-" + path);
  assert.ok(item);
  assert.equal(item.paths[0], "/demo/" + path);
  assert.ok(!drawn.has("file-d0"));
  let menu, into;
  panel.menu = e => { menu = e; };
  panel.dropped = (_, dir) => { into = dir; };
  item.right();
  item.drop({ paths: ["/external"] });
  assert.equal(menu.path, path);
  assert.equal(into, "d5");
  panel.toggle("d5", { notify() {} });
  draw();
  assert.equal(panel.tree.length, 3970);
  assert.ok(!panel.tree.includes(path));
});

test("a reveal outside the render window scrolls to the actual row after the top spacer", () => {
  const { panel, scroll, draw, jumps } = tree();
  draw();
  panel.showRow(panel.tree[4409]);
  assert.equal(panel.scrollTo, "d9/439.txt");
  const last = draw();
  panel.scrollToRow(4409);
  assert.equal(jumps.at(-1), last.length - 1);
  scroll.y = 4400 * ROW;
  panel.scrollTo = "d0";
  draw();
  panel.scrollToRow(0);
  assert.equal(jumps.at(-1), 0);
});
