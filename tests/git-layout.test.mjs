import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { events, functionsFrom, view } from "./mod-view.mjs";
import * as git from "../mods/git-diff/git.js";
import * as review from "../mods/git-diff/review.js";
import * as workflow from "../mods/git-diff/workflow.js";

const src = name => new URL("../mods/git-diff/" + name + ".js", import.meta.url);
const { hasSidebarList, SIDEBAR_LIST } = functionsFrom(src("navigation"), {}, ["hasSidebarList", "SIDEBAR_LIST"]);
const { graphLayout } = functionsFrom(src("graph-view"), { DISPLAY_LANES: 48 }, ["graphLayout"]);

function fixture() {
  const nodes = new Map(), labels = [], textNodes = new Map(), data = new Map(), requests = [];
  const { cx, settle } = events();
  cx.stop_propagation = () => {};
  const rendered = new WeakMap();
  function element() {
    const node = { children: [] };
    const el = new Proxy(node, { get: (_, method) => (value, fn) => {
      if (method === "id") nodes.set(value, node);
      if (method === "when" && value) fn(el);
      if (method === "child" && rendered.has(value)) node.children.push(rendered.get(value));
      if (method === "child" && typeof value === "string") {
        labels.push(value);
        textNodes.set(value, node);
      }
      if (method === "text_size") node.fontSize = value;
      if (method === "truncate") node.truncated = true;
      if (["h", "w", "left", "max_w", "tooltip", "text_ellipsis_middle", "text_ellipsis_start"].includes(method))
        node[method] = value ?? true;
      if (method === "on_click" || method === "on_hover") node[method] = value;
      return el;
    } });
    rendered.set(el, node);
    return el;
  }
  const elements = { div: element, h_flex: element, v_flex: element, svg: element, image: element };
  const fileRows = functionsFrom(src("file-row"), elements, ["fileLabel", "lineCounts"]);
  const panel = view(src("source-control"), {
    ...elements, ...workflow, ...fileRows, git, SIDEBAR_LIST, checking: () => false, settings: () => ({}),
    shared: key => data.get(key), setShared: (key, value) => data.set(key, value),
    fileIcon: () => null, isLight: () => false, Scrollbar: { vertical: element },
    Textarea: { new: element }, Input: { new: element },
  });
  const cwd = "/repo";
  Object.assign(panel, { pin: { cwd }, choice: {}, surveys: new Map(), pending: {},
    writers: new Map(), drafts: new Map(), message: "", collapsed: new Set(), view: "work", panelWidth: 260,
    bare: true, ask: r => requests.push(r), wsl: "Ubuntu" });
  panel.reset();
  panel.root = cwd;
  panel.context = panel.key();
  panel.status.staged = [{ path: "src/main.ts", mark: "A" }];
  panel.status.unstaged = [{ path: "src/main.ts", mark: "M" }, { path: "test.ts", mark: "U" }];
  panel.stats.unstaged["src/main.ts"] = { add: 6, del: 2 };
  const draw = () => {
    labels.length = 0;
    nodes.clear();
    textNodes.clear();
    panel.head({});
    panel.work({});
  };
  return { panel, nodes, labels, textNodes, fileRows, data, requests, draw, settle, cx, elements };
}

test("sidebar file labels stay readable beside hover actions without resizing the review list", () => {
  const { panel, draw, nodes, textNodes, fileRows } = fixture();
  const name = "项目侧栏与搜索结果的长文件名.ts", path = "components/" + name;
  panel.status.unstaged = [{ path, mark: "M" }];
  panel.hot = "unstaged/" + path;
  draw();
  assert.ok(nodes.has("stage-" + panel.hot));
  assert.equal(nodes.get("git-view-work").fontSize, 13);
  assert.equal(textNodes.get(name).fontSize, 14);
  assert.ok(textNodes.get(name).truncated);
  assert.ok(textNodes.get(name).text_ellipsis_middle);
  assert.ok(textNodes.get("components").text_ellipsis_start);
  assert.equal(textNodes.get("components").fontSize, 13);
  assert.equal(textNodes.get("M").fontSize, 12);

  fileRows.fileLabel({}, path);
  assert.equal(textNodes.get(name).fontSize, 13);
  assert.equal(textNodes.get(name).text_ellipsis_middle, undefined);
  assert.equal(textNodes.get("components").fontSize, 12);
});

test("the compact Changes view keeps the composer below files and stages only the hovered group", () => {
  const { panel, nodes, labels, requests, draw, cx } = fixture();
  const dialogs = [];
  const { rows } = functionsFrom(src("menu"), { openOverlay: p => dialogs.push(p.props.confirm) }, ["rows"]);
  let menu;
  panel.menu = request => { menu = rows(request); };
  draw();
  const ids = [...nodes.keys()];
  assert.ok(ids.indexOf("git-work") < ids.indexOf("scm-composer"));
  assert.ok(nodes.has("git-commit") && nodes.has("stage-all") && nodes.has("scm-filter"));
  assert.ok(!nodes.has("scm-stash") && !nodes.has("stage-unstaged/src/main.ts"));
  assert.ok(labels.includes("Untracked") && labels.includes("Unstaged") && labels.includes("+6"));
  for (const group of ["unstaged", "staged"]) {
    const key = group + "/src/main.ts";
    nodes.get("scm-file-" + key).on_hover(true, cx);
    draw();
    assert.ok(!nodes.has("discard-" + key));
    nodes.get("more-" + key).on_click({}, cx);
    assert.ok(menu.some(x => x.label === "Open in Editor"));
    const discard = menu.find(x => x.label === "Discard Changes…");
    assert.equal(Boolean(discard), group === "unstaged");
    if (discard) {
      discard.act();
      assert.equal(dialogs[0].request.path, "src/main.ts");
      assert.equal(dialogs[0].request.op, "discard");
      assert.match(dialogs[0].detail, /staged changes/);
    }
    nodes.get("stage-" + key).on_click({}, cx);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [
    { op: "stage", paths: ["src/main.ts"] }, { op: "unstage", paths: ["src/main.ts"] },
  ]);
  panel.panelWidth = 331;
  panel.status.unstaged.push({ path: "conflict.txt", mark: "!" });
  draw();
  assert.ok(nodes.has("scm-stash") && nodes.has("resolve-merge/conflict.txt"));
  assert.ok(!nodes.has("git-commit"));
});

test("Changes reserves space for duplicate names and keeps actions and status in place", () => {
  const { panel, nodes, textNodes, requests, draw, cx } = fixture();
  const key = "unstaged/src/main.ts", file = () => nodes.get("scm-file-" + key);
  draw();
  assert.equal(textNodes.get("main.ts").max_w, undefined); // Same path in both groups.
  panel.status.unstaged.push({ path: "test/main.ts", mark: "M" });
  for (const width of [260, 300, 430]) {
    panel.panelWidth = width;
    draw();
    assert.equal(textNodes.get("main.ts").max_w, "55%");
    assert.equal(file().h, 26);
    const columns = () => file().children.slice(-2).map(item => item.w);
    assert.deepEqual(columns(), [46, 13]);
    file().on_hover(true, cx);
    draw();
    assert.deepEqual(columns(), [46, 13]);
    file().on_hover(false, cx);
  }
  file().on_click({ modifiers: { control: true } }, cx);
  draw();
  assert.ok(file().children.some(c => c.left === 0 && c.w === 2));
  assert.ok(nodes.has("stage-" + key));
  nodes.get("scm-file-unstaged/test/main.ts").on_click({ modifiers: { control: true } }, cx);
  file().on_hover(true, cx);
  draw();
  assert.match(nodes.get("stage-" + key).tooltip, /2 selected files/);
  nodes.get("stage-" + key).on_click({}, cx);
  assert.deepEqual(Array.from(requests[0].paths), ["src/main.ts", "test/main.ts"]);
});

test("the compact Git header can expose remote commands without starting a sync", () => {
  const { panel, nodes, requests, draw, cx } = fixture();
  panel.remoteNames = ["origin"];
  panel.status.branch = "feature/sidebar";
  panel.status.ahead = 2;
  draw();
  assert.equal(nodes.get("git-head").h, 32);
  assert.ok(nodes.has("git-branch-picker-button"));
  assert.match(nodes.get("git-remote-tools").tooltip, /↑2/);
  assert.ok(!nodes.has("git-fetch"));
  nodes.get("git-remote-tools").on_click({}, cx);
  draw();
  for (const name of ["fetch", "pull", "push", "sync"]) assert.ok(nodes.has("git-" + name));
  assert.deepEqual(requests, []);
  nodes.get("git-fetch").on_click({}, cx);
  assert.equal(requests[0].op, "fetch");
});

function gitLayout() {
  const tree = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  const side = tree.children.find(n => n.id === "sidebar");
  const stack = side.children.find(n => n.id === "panel-body");
  stack.active = "git";
  return { tree, side, stack };
}

test("only a visible, unfiltered working tree from the same checkout replaces the review list", async () => {
  const { panel, settle, cx, data } = fixture();
  const { tree, side, stack } = gitLayout();
  const req = { root: "/repo", source: { kind: "work" } };
  const matches = (request = req, wsl = "Ubuntu") => hasSidebarList(tree, data.get(SIDEBAR_LIST), request, wsl);
  const publish = async () => { panel.publishList(cx); await settle(); };
  await publish();
  assert.equal(matches(), true);
  assert.equal(matches({ ...req, root: "/another" }), false);
  assert.equal(matches({ ...req, on: "build" }), false);
  assert.equal(matches(req, null), false);
  assert.equal(matches({ ...req, source: { kind: "history" } }), false);
  side.hidden = true;
  assert.equal(matches(), false);
  side.hidden = false;
  stack.active = "files";
  assert.equal(matches(), false);
  stack.active = "git";
  panel.filtering = true;
  await publish();
  assert.equal(matches(), false);
  panel.filtering = false;
  panel.view = "graph";
  await publish();
  assert.equal(matches(), false);
});

test("opening a Graph file reuses the visible list for that commit and parent only", async () => {
  const { panel, nodes, data, settle, cx, elements } = fixture();
  const { tree, side } = gitLayout();
  const sha = "a".repeat(40), parent = "b".repeat(40), other = "c".repeat(40);
  const files = ["docs/guide.md", "src/main.js", "tests/main.test.mjs"].map(path => ({ path, mark: "M" }));
  panel.view = "graph";
  panel.commits = [{ sha, parents: [parent, other], subject: "Update guide", time: 1 }];
  panel.index.set(sha, 0);
  panel.sel = { kind: "commit", sha };
  panel.details.set(sha, { files });
  const viewer = view(src("main"), {
    ...elements, review, hasSidebarList, SIDEBAR_LIST, layout: () => tree, shared: key => data.get(key),
    settings: () => ({ wsl: "Ubuntu" }), panes: () => [], theme: () => ({}), localStorage: { setItem() {} },
  });
  Object.assign(viewer, { size: { width: 1100 }, pending: {}, viewed: {}, handle: { focus() {} },
    watch() {}, lists() { this.groups = [{ files }]; }, bar() {}, list() {}, table() {} });
  panel.pane = (_, req) => viewer.take(req, cx);
  const width = async () => {
    panel.publishList(cx);
    await settle();
    viewer.render(cx);
    return viewer.diffWidth();
  };
  panel.detail({});
  nodes.get("git-c-0").on_click({}, cx);
  assert.equal(viewer.want.path, files[0].path);
  assert.equal(await width(), 1100);
  nodes.get("gd-toggle-list").on_click({}, cx);
  assert.equal(await width(), 850);
  nodes.get("git-c-1").on_click({}, cx);
  assert.equal(await width(), 850);
  viewer.take({ root: panel.root, source: { kind: "commit", sha, parent: other } }, cx);
  assert.equal(await width(), 850);
  nodes.get("git-c-0").on_click({}, cx);
  assert.equal(await width(), 1100);
  side.hidden = true;
  assert.equal(await width(), 850);
  side.hidden = false;
  viewer.take({ root: panel.root, source: { kind: "commit", sha: other, parent } }, cx);
  assert.equal(await width(), 850);
  nodes.get("git-c-0").on_click({}, cx);
  assert.equal(await width(), 1100);
  panel.sel.other = other;
  assert.equal(await width(), 850);
  delete panel.sel.other;
  panel.details.set(sha, { loading: true });
  assert.equal(await width(), 850);
  panel.details.set(sha, { files: Array(301).fill(files[0]) });
  assert.equal(await width(), 850);
});

test("manually opening both file lists leaves the standalone review preference alone", () => {
  const viewer = view(src("main"), { review, settings: () => ({ zoom: 1 }) });
  Object.assign(viewer, { size: { width: 1100 }, sharedList: true, groups: [{}], pending: {}, doc: {} });
  assert.equal(viewer.diffWidth(), 1100);
  viewer.command("toggle-list");
  assert.equal(viewer.diffWidth(), 850);
  viewer.command("toggle-list");
  assert.equal(viewer.diffWidth(), 1100);
  viewer.sharedList = false;
  assert.equal(viewer.diffWidth(), 850);
  assert.deepEqual(viewer.pending, {});
});

test("automatic comparison leaves room for code after the gutters at the actual font size", () => {
  const { fit, GitDiff } = functionsFrom(src("main"), {
    review, View: class {}, settings: () => ({ zoom: 1, font_size: 14, font_family: "JetBrains Mono" }),
  }, ["fit", "GitDiff"]);
  fit();
  const viewer = Object.assign(new GitDiff(), { size: { width: 565 }, groups: [], mode: "auto", doc: {} });
  assert.equal(viewer.layout(), "unified");
  viewer.mode = "split";
  assert.equal(viewer.layout(), "split");
  viewer.mode = "auto";
  viewer.size.width = 760;
  assert.equal(viewer.layout(), "split");
});

test("Lark Plus fits two 32-column Git views at 653 px", () => {
  const { fit, GitDiff } = functionsFrom(src("main"), {
    review, View: class {}, settings: () => ({ font_size: 14, font_family: "Loopy Lark Plus SC" }),
  }, ["fit", "GitDiff"]);
  fit();
  const viewer = Object.assign(new GitDiff(), { size: { width: 652 }, groups: [], mode: "auto", doc: {} });
  assert.equal(viewer.layout(), "unified");
  viewer.size.width = 653;
  assert.equal(viewer.layout(), "split");
});

test("graph metadata moves below the log in small panes without consuming the subject column", () => {
  for (const width of [280, 460, 580, 640, 919, 920, 1280, 1800]) {
    const { side, author, date, sha, track } = graphLayout(width, 700, 48);
    assert.equal(side > 0, width >= 920);
    assert.ok(width - side - author - date - sha - track - 50 > 100);
  }
  assert.equal(graphLayout(1200, 270, 4).side, 0);
});
