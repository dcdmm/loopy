import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const ops = functionsFrom(source("ops"), {}, ["under", "parent", "base", "within"]);
const { rowWindow, ROW, TREE_PAD, gitMarks } = functionsFrom(source("main"), { ops, View: class {} }, ["rowWindow", "ROW", "TREE_PAD", "gitMarks"]);

function tree() {
  const drawn = new Map(), jumps = [];
  const scroll = {
    y: 0, height: 560,
    offset() { return { y: this.y }; },
    viewport_size() { return { height: this.height }; },
    scroll_to_item(i) { jumps.push(i); },
  };
  const nodes = new WeakMap();
  const element = () => {
    const handlers = { children: [] };
    const el = new Proxy(handlers, { get: (node, method) => (...args) => {
      if (method === "id") drawn.set(args[0], node);
      if (method === "when" && args[0]) args[1](el);
      if (method === "child") {
        if (typeof args[0] === "string") node.text = args[0];
        else node.children.push(nodes.get(args[0]));
      }
      if (["text_color", "bg", "size", "opacity", "left", "w", "pl", "tooltip"].includes(method)) node[method] = args[0];
      if (method === "text_ellipsis_middle") node.middle = true;
      if (method === "h") node.height = args[0];
      if (method === "height") return node.height;
      if (method === "drag_paths") node.paths = args[0];
      if (method === "on_drop") node.drop = args[0];
      if (method === "on_mouse_down") node[args[0]] = args[1];
      return el;
    } });
    nodes.set(el, handlers);
    return el;
  };
  const panel = view(source("main"), {
    ops: { ...ops, waiting: () => false, canShare: () => true },
    ...functionsFrom(source("selection"), { ...ops }, ["prune", "ordered", "outermost", "toggle"]),
    h_flex: element, v_flex: element, div: element, svg: element, fileIcon() {}, isLight: () => false,
    props: () => ({ bare: true }), theme: () => ({}), settings: () => ({}), window: () => ({ platform: "windows" }),
    shared: () => null, focused: () => null, spaces: () => [], panes: () => [], keys: () => [],
  });
  const dirs = Array.from({ length: 10 }, (_, i) => ({ name: `d${i}`, dir: true }));
  const entries = new Map([["", dirs]]);
  for (const d of dirs) entries.set(d.name, Array.from({ length: 440 }, (_, i) => ({ name: `${i}.txt` })));
  Object.assign(panel, {
    root: "/demo", scroll, entries, folders: new Set(dirs.map(d => d.name)),
    selection: new Set(), nestedGit: new Map(), tree: [],
  });
  const git = panel.git = { changed: {}, marks: {}, ignored: new Set() };
  function draw(t = {}, state = {}) {
    drawn.clear();
    return panel.rows("", 0, [], t, { git, ...state });
  }
  return { panel, scroll, drawn, draw, jumps };
}

test("a blank press targets the displayed folder across redraws and a row press takes priority", () => {
  const { panel, drawn } = tree();
  const requests = [];
  let focus = false, stopped = false;
  const cx = { notify() {}, stop_propagation() { stopped = true; } };
  Object.assign(panel, {
    handle: { focus() { focus = true; }, is_focused: () => focus },
    refresh() {}, activeFile: () => "d0/0.txt", act: r => requests.push([r.op, r.to]),
  });
  const press = (id, modifiers = {}) => {
    stopped = false;
    const e = { position: { x: 20, y: 40 }, modifiers };
    if (id) drawn.get(id).left?.(e, cx);
    if (!stopped) drawn.get("files-tree").left?.(e, cx);
    if (!stopped) drawn.get("files").left(e, cx);
    panel.render(cx);
  };
  const paste = () => panel.treeKey({ key: "v", modifiers: { control: true } }, cx);
  panel.entries.set("d0", panel.entries.get("d0").slice(0, 5));
  panel.render(cx);
  panel.selection.add("d0");
  panel.scrollTo = "d0/3.txt";
  press("files-tail");
  assert.equal(focus, true);
  assert.deepEqual(Array.from(panel.chosen(false)), []);
  paste();
  press("file-d0");
  assert.equal(panel.drag.path, "d0");
  paste();
  press("file-d1/0.txt");
  paste();
  press(null); // tree padding
  assert.equal(panel.drag, null);
  paste();
  panel.treeKey({ key: "down", modifiers: {} }, cx);
  paste();
  assert.deepEqual(requests, [["paste", ""], ["paste", "d0"], ["paste", "d1"], ["paste", ""], ["paste", "d0"]]);
});

test("sidebar guides follow folder boundaries and preserve space for long filenames", () => {
  const { panel, draw, drawn, scroll } = tree();
  panel.bare = true;
  scroll.viewport_size = () => ({ width: 248, height: 560 });
  const name = "sidebar-navigation-with-many-parts.test.mjs";
  const entries = panel.entries = new Map(), folders = panel.folders = new Set();
  let prefix = "";
  for (let i = 0; i < 12; i++) {
    entries.set(prefix, [{ name: "a", dir: true }]);
    prefix = prefix ? prefix + "/a" : "a";
    folders.add(prefix);
  }
  entries.set(prefix, [{ name }]);
  entries.get("").push({ name: "ab", dir: true });
  folders.add("ab");
  entries.set("ab", [{ name }]);
  const highlight = prefix + "/" + name;
  draw({ accent: "cyan", border: "gray", list_selection: "selected" }, { highlight, focused: true });
  const file = drawn.get("file-" + highlight), other = drawn.get("file-ab/" + name);
  assert.equal(file.tooltip, highlight);
  assert.equal(file.children[2].middle, true);
  assert.equal(file.children[2].text, name);
  assert.equal(file.bg, "selected");
  assert.equal(file.pl, 8 + 5 * 16);
  assert.deepEqual(file.children.filter(c => c.w === 1).map(c => c.bg), Array(5).fill("cyan"));
  assert.equal(file.children.find(c => c.w === 2).left, 0);
  assert.deepEqual(other.children.filter(c => c.w === 1).map(c => c.bg), ["gray"]);
  assert.equal(other.children.some(c => c.w === 2), false);
});

test("Files colors names and aligns subdued Git badges with the dots on collapsed folders", () => {
  const { panel, drawn, draw } = tree();
  const git = gitMarks({ code: 0, stdout: [
    " M mods/plugin/main.js", " M README.md", "?? image.png", "A  staged.js",
    "!! cache/", "?? fresh/a", "A  fresh/b", " D removed/file",
  ].join("\0") + "\0" }, panel.root);
  panel.entries = new Map([["", [
    ...["mods", "fresh", "removed", "cache"].map(name => ({name, dir: true})),
    ...["README.md", "image.png", "staged.js", "clean"].map(name => ({name})),
  ]]]);
  const theme = { foreground: "regular", dim: "muted", git_modified: "gold", ansi2: "green", list_selection: "selected" };
  const parts = path => drawn.get("file-" + path).children.slice(2);
  draw(theme, { git, loopy: true, highlight: "image.png" });
  assert.equal(drawn.get("file-image.png").bg, "selected");
  for (const [path, color] of [["mods", "#e3c28e"], ["fresh", "#77ca92"], ["removed", "#f48771"]]) {
    const [name, dot] = parts(path);
    assert.equal(name.text_color, color);
    assert.equal(dot.bg, color);
    assert.equal(dot.opacity, 0.4);
    assert.equal(dot.text, undefined);
  }
  for (const [path, mark, color] of [["README.md", "M", "#e3c28e"], ["image.png", "U", "#77ca92"], ["staged.js", "A", "#77ca92"]]) {
    const [name, badge] = parts(path);
    assert.equal(name.text_color, color);
    assert.equal(badge.text, mark);
    assert.equal(badge.text_color, color);
    assert.equal(badge.opacity, 0.75);
  }
  assert.equal(parts("cache")[0].text_color, "muted");
  assert.equal(parts("clean")[0].text_color, "#cecdcd");
  for (const path of ["cache", "clean"]) assert.equal(parts(path).length, 1);
  draw(theme, { git });
  assert.equal(parts("mods")[0].text_color, "gold");
  assert.equal(parts("image.png")[0].text_color, "green");
  assert.equal(parts("clean")[0].text_color, "regular");
});

test("mixed changes reach every ancestor, with conflicts distinct from untracked files", () => {
  const git = gitMarks({ code: 0, stdout: "?? src/new\0 M src/lib/edit\0AA src/lib/both\0AM edited\0" }, "/demo");
  assert.equal(git.changed["/demo/src/lib"], "!");
  assert.equal(git.changed["/demo/src"], "!");
  assert.equal(git.rootMark, "!");
  assert.equal(git.marks["/demo/edited"].mark, "M");
  for (const xy of ["AA", "DD", "AU", "UD", "UA", "DU", "UU"]) {
    assert.equal(gitMarks({ code: 0, stdout: xy + " file\0" }, "/demo").marks["/demo/file"].mark, "!");
  }
  const mixed = gitMarks({ code: 0, stdout: "?? src/new\0 M src/lib/edit\0" }, "/demo");
  assert.equal(mixed.changed["/demo/src"], "M");
});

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
  let stopped = 0;
  item.right({}, { notify() {}, stop_propagation: () => stopped++ });
  assert.equal(stopped, 1);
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
