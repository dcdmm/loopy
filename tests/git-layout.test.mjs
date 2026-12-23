import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { events, functionsFrom, view } from "./mod-view.mjs";
import * as git from "../mods/git-diff/git.js";
import * as commitDiff from "../mods/git-diff/commit-diff.js";
import * as review from "../mods/git-diff/review.js";
import * as workflow from "../mods/git-diff/workflow.js";

const src = name => new URL("../mods/git-diff/" + name + ".js", import.meta.url);
const { hasSidebarList, SIDEBAR_LIST } = functionsFrom(src("navigation"), {}, ["hasSidebarList", "SIDEBAR_LIST"]);
const { graphLayout } = functionsFrom(src("graph-view"), { DISPLAY_LANES: 48 }, ["graphLayout"]);

function fixture({ zoom = 1, exec } = {}) {
  const nodes = new Map(), labels = [], textNodes = new Map(), data = new Map(), requests = [];
  const { cx, settle } = events();
  cx.stop_propagation = () => {};
  const rendered = new WeakMap();
  let virtual = false;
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
      if (["h", "w", "left", "max_w", "open_delay", "tooltip", "text_ellipsis_middle", "text_ellipsis_start"].includes(method))
        node[method] = value ?? true;
      if (method === "overflow_y_scrollbar") node.scrollable = true;
      if (method.startsWith("on_")) {
        assert.ok(!virtual, "no " + method + " handler in a virtual row");
        node[method] = value;
      }
      return el;
    } });
    rendered.set(el, node);
    return el;
  }
  const elements = { div: element, h_flex: element, v_flex: element, svg: element, image: element };
  const settings = () => ({ zoom });
  const { CommitCards } = functionsFrom(src("commit-card"), {
    ...elements, ...git, settings, HoverCard: { new: id => element().id(id) },
  }, ["CommitCards"]);
  const graphHost = { CommitCards, Scrollbar: { vertical: element }, v_virtual_list(id, count, height, key, rows) {
    virtual = true;
    try { return element().id(id).children(rows({ start: 0, end: count })); }
    finally { virtual = false; }
  } };
  const fileRows = functionsFrom(src("file-row"), elements, ["fileLabel", "lineCounts"]);
  const panel = view(src("source-control"), {
    ...elements, ...workflow, ...fileRows, ...graphHost, git, commitDiff, SIDEBAR_LIST, checking: () => false, settings, exec,
    shared: key => data.get(key), setShared: (key, value) => data.set(key, value),
    fileIcon: () => null, isLight: () => false,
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
  return { panel, nodes, labels, textNodes, fileRows, data, requests, draw, settle, cx, elements, graphHost };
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

test("Graph keeps a single summary line and reads only the hovered commit, even at a zoom", async () => {
  const sha = "a".repeat(40), parent = "b".repeat(40), reads = [];
  const message = "标题\n\n" + "Long message ".repeat(150) + "end";
  const { panel, nodes, labels, requests, cx, settle } = fixture({ zoom: 2, exec: async (_, args) => {
    reads.push(args.at(-2));
    return { code: 0, stdout: ["Alice", "a@example.org", "2026-12-22T12:01:00+08:00", "Bob", "b@example.org",
      "2026-12-22T12:10:00+08:00", message, "\n4\t2\tguide.md", ""].join("\0") };
  } });
  let timer, offset = 0;
  cx.timer.after = (_, fn) => { timer = fn; return { cancel() { timer = null; } }; };
  const fire = async () => { const fn = timer; timer = null; fn?.(cx); await settle(); };
  panel.view = "graph";
  panel.scroll = { offset: () => ({ y: offset }), viewport_size: () => ({ width: 280, height: 52 }), content_size: () => ({ height: 78 }) };
  panel.commits = [{ sha: "WORK", parents: [sha] }, { sha, parents: [parent], subject: "A long subject", author: "A" },
    { sha: parent, parents: [], subject: "标题", author: "Alice" }];
  panel.rows = panel.commits.map(() => ({ lane: 0, color: 1, lines: [] }));
  panel.pills.set(parent, [{ kind: "tag", name: "v1" }]);
  panel.index.set(sha, 1);
  panel.sel = { kind: "commit", sha };
  panel.details.set(sha, { files: [{ path: "file.txt", mark: "M" }] });
  panel.hub = { runs: { [sha]: { name: "test", state: "fail" } } };
  panel.graph({});
  panel.detail({});
  assert.equal(nodes.get("git-commit-summary").h, 26);
  assert.ok(nodes.get("git-commit-subject").truncated);
  assert.ok(!nodes.has("commit-row-WORK"));
  nodes.get("git-sha").on_click({}, cx);
  nodes.get("git-run").on_click({}, cx);
  assert.deepEqual(requests.map(r => r.op), ["copy", "failure"]);
  const viewport = nodes.get("git-graph-viewport");
  const move = y => viewport.on_mouse_move({ local_position: { y } }, cx);
  move(4);
  await fire();
  move(60);
  viewport.on_hover(false, cx);
  await fire();
  assert.deepEqual(reads, []);
  move(60);
  viewport.on_scroll_wheel({ local_position: { y: 60 } }, cx);
  offset = 26;
  await fire();
  await fire();
  assert.deepEqual(reads, [parent]);
  assert.equal(panel.sel.sha, sha);
  panel.graph({});
  assert.ok(nodes.get("commit-row-" + parent + "-scroll").scrollable);
  for (const label of [message.split("\n\n")[1], "Alice <a@example.org>", parent, "v1", "1 file changed", "+4", "−2"])
    assert.ok(labels.includes(label), label);
  nodes.get("git-commit-subject").on_hover(true, cx);
  await fire();
  move(60);
  await fire();
  assert.deepEqual(reads, [parent, sha]);
});

test("Graph shows the log message before stats arrive and skips Git entirely for known files", async () => {
  const reads = [];
  let resolve;
  const { panel, cx, elements, nodes, labels, settle } = fixture({ exec: (_, args) => {
    reads.push(args);
    return new Promise(done => { resolve = done; });
  } });
  const cards = panel.commitCards(), first = "a".repeat(40), last = "b".repeat(40);
  const info = { author: "Alice", email: "a@test", date: "2026-12-23T12:01:00+08:00", message: "Title\n\nBody from history" };
  const row = { sha: first, subject: "Title", parents: [last], info: { ...info, committer: "Alice", address: info.email, committed: info.date } };
  cx.timer.after = (delay, fn) => { assert.ok(delay < 100); fn(cx); };
  cards.point(row, cx);
  cards.wrap({}, elements.div(), row, []);
  assert.ok(nodes.get("commit-row-" + first).open_delay < 100);
  assert.ok(labels.includes("Body from history"));
  assert.ok(!labels.some(l => l.includes("undefined")));
  assert.ok(reads[0].includes("--format="));
  resolve({ code: 0, stdout: "3\t1\tfile.js\0" });
  await settle();
  assert.equal(cards.cache.get(first).add, 3);
  panel.details.set(last, { files: [{ path: "app.js", add: 4, del: 3 }] });
  cards.point({ ...row, sha: last }, cx);
  await settle();
  assert.equal(reads.length, 1);
  assert.equal(cards.cache.get(last).add, 4);
});

test("late responses leave the last hover readable when the pointer moves onto the card", async () => {
  const jobs = [];
  const { panel, cx, settle, nodes, elements } = fixture({ exec: () => new Promise(resolve => jobs.push(resolve)) });
  const cards = panel.commitCards(), first = "a".repeat(40), last = "b".repeat(40);
  let open;
  cx.timer.after = (_, fn) => { open = () => fn(cx); return { cancel() {} }; };
  cards.point({ sha: first }, cx);
  open();
  cards.point({ sha: last }, cx);
  open();
  cards.cancel();
  const result = { code: 0, stdout: ["A", "", "", "A", "", "", "Subject", ""].join("\0") };
  jobs[1](result);
  jobs[0](result);
  await settle();
  for (const sha of [first, last]) cards.wrap({}, elements.div(), { sha, parents: [], subject: "Subject" }, []);
  assert.ok(nodes.has("commit-row-" + last + "-scroll"));
  assert.ok(!nodes.has("commit-row-" + first + "-scroll"));
});

test("hover accounts for rounded heights deep in history and ignores the pagination row", () => {
  const { panel, nodes, cx } = fixture({ zoom: 1.3 });
  const cards = panel.commitCards();
  const rows = Array.from({ length: 1000 }, (_, i) => ({ sha: String(i).padStart(40, "0") }));
  const step = 34 / 1.3;
  const scroll = { offset: () => ({ y: 990 * step }), viewport_size: () => ({ height: 11 * step }),
    content_size: () => ({ height: 1001 * step }) };
  cards.viewport(rows, scroll, 26, () => {}, true).id("test");
  const move = y => nodes.get("test").on_mouse_move({ local_position: { y } }, cx);
  move(17);
  assert.equal(cards.pointed, rows[990].sha);
  move(9 * 34 + 17);
  assert.equal(cards.pointed, rows[999].sha);
  move(10 * 34 + 17);
  assert.equal(cards.pointed, null);
});

test("the full Git Graph offers the same card from its row and single-line title", () => {
  const { elements, graphHost, nodes } = fixture();
  const { GraphView } = functionsFrom(src("graph-view"), { ...elements, ...graphHost, DISPLAY_LANES: 48,
    VirtualListScrollHandle: { new: () => ({}) } }, ["GraphView"]);
  const graph = new GraphView({ root: "/repo" }, () => assert.fail("no Git reads while rendering"));
  const sha = "d".repeat(40);
  graph.selected = { sha, subject: "title", day: "2026-12-22", author: "Alice", parents: [], refs: [], edges: [], node: 0, color: 1 };
  graph.rows = [graph.selected];
  graph.more = false;
  for (const width of [430, 1200]) {
    nodes.clear();
    graph.render({}, { width: () => width, height: () => 650, button: elements.div, paneControls: elements.div });
    assert.ok(nodes.has("commit-row-" + sha) && nodes.has("commit-title-" + sha));
    assert.ok(nodes.get("graph-subject").truncated);
    assert.ok(nodes.has(width < 920 ? "graph-details-bottom" : "graph-details-right"));
  }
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
  assert.equal(commitDiff.lookup(viewer.req, panel.wsl).files, files);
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
