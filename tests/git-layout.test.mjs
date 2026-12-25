import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { events, functionsFrom, view } from "./mod-view.mjs";
import * as git from "../mods/git-diff/git.js";
import * as diff from "../mods/git-diff/diff.js";
import * as syntax from "../mods/git-diff/syntax.js";
import * as wrap from "../mods/git-diff/wrap.js";
import * as commitDiff from "../mods/git-diff/commit-diff.js";
import * as review from "../mods/git-diff/review.js";
import * as workflow from "../mods/git-diff/workflow.js";

const src = name => new URL("../mods/git-diff/" + name + ".js", import.meta.url);
const { hasSidebarList, SIDEBAR_LIST } = functionsFrom(src("navigation"), {}, ["hasSidebarList", "SIDEBAR_LIST"]);
const { graphLayout } = functionsFrom(src("graph-view"), { DISPLAY_LANES: 48 }, ["graphLayout"]);

function fixture({ zoom = 1, exec, range } = {}) {
  const nodes = new Map(), labels = [], textNodes = new Map(), data = new Map(), requests = [], popups = [];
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
      if (method === "children") for (const child of value) if (rendered.has(child)) node.children.push(rendered.get(child));
      if (method === "child" && typeof value === "string") {
        labels.push(value);
        textNodes.set(value, node);
      }
      if (method === "text_size") node.fontSize = value;
      if (method === "transition") node.transition = { property: value, ...fn };
      if (method === "truncate") node.truncated = true;
      if (method === "content") {
        popups.push(node);
        node.content = rendered.get(value);
      }
      if (["h", "w", "px", "left", "top", "anchor", "max_w", "tooltip", "text_ellipsis_middle", "text_ellipsis_start", "cursor_col_resize"].includes(method))
        node[method] = value ?? true;
      if (method === "overflow_y_scrollbar") node.scrollable = true;
      if (method.startsWith("on_")) {
        assert.ok(!virtual, "no " + method + " handler in a virtual row");
        node[method] = fn ?? value;
      }
      return el;
    } });
    rendered.set(el, node);
    return el;
  }
  const elements = { div: element, h_flex: element, v_flex: element, svg: element, image: element,
    Popover: { new: id => element().id(id) } };
  const settings = () => ({ zoom });
  const { CommitCards } = functionsFrom(src("commit-card"), {
    ...elements, ...git, settings, Popup: { new: (id, trigger) => element().id(id).child(trigger) },
  }, ["CommitCards"]);
  const graphHost = { CommitCards, Scrollbar: { vertical: element }, v_virtual_list(id, count, height, key, rows) {
    const visible = range?.(id, count) ?? { start: 0, end: count };
    const el = element().id(id);
    Object.assign(nodes.get(id), { count, height, key, rows, visible });
    virtual = true;
    try {
      const batch = rows(visible);
      assert.equal(batch.length, visible.end - visible.start);
      return el.children(batch);
    }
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
    bare: true, ask: r => requests.push(r), wsl: "Ubuntu",
    workScroll: graphScroll(), compactScroll: graphScroll(), changedScroll: graphScroll() });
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
  const work = (i, right = 110, props = {}) => {
    const scroll = panel.view === "work" ? panel.workScroll : panel.compactScroll;
    const list = nodes.get("git-work"), viewport = nodes.get("git-work-viewport");
    assert.ok(i >= list.visible.start && i < list.visible.end);
    const width = (panel.panelWidth - 10) * zoom;
    const y = (i + 0.5) * Math.round(list.height * zoom) - scroll.y * zoom;
    const event = { bounds: { width }, local_position: { x: width - right * zoom, y }, ...props };
    return {
      hover: () => viewport.on_mouse_move(event, cx),
      leave: () => viewport.on_hover(false, cx),
      wheel: () => viewport.on_scroll_wheel(event, cx),
      menu: () => list.on_item_secondary_click(list.key(i), event, cx),
      press: () => viewport.on_mouse_down(event, cx),
      release: () => list.on_item_click(list.key(i), cx),
      click() { this.press(); this.release(); },
    };
  };
  return { panel, nodes, labels, textNodes, fileRows, data, requests, draw, settle, cx, elements, graphHost, popups, work };
}

function hoverClock(cx) {
  let time = 0;
  const timers = new Set();
  cx.timer.after = (delay, fn) => {
    const timer = { at: time + delay, fn, cancel() { timers.delete(timer); } };
    timers.add(timer);
    return timer;
  };
  return ms => {
    const until = time + ms;
    while (timers.size) {
      const next = [...timers].sort((a, b) => a.at - b.at)[0];
      if (next.at > until) break;
      next.cancel();
      time = next.at;
      next.fn(cx);
    }
    time = until;
  };
}

function graphScroll(height = 260, total = 260) {
  return { y: 0, offset() { return { y: this.y }; }, viewport_size: () => ({ width: 280, height }),
    scroll_to_item(i) { this.reveal = i; },
    content_size: () => ({ height: total }) };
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

test("the minimum sidebar width makes room for the change count and staging action", () => {
  const { panel, nodes, labels, draw } = fixture();
  panel.status.staged = [];
  panel.status.unstaged = Array.from({ length: 110 }, (_, i) => ({ path: "file" + i, mark: "U" }));
  panel.panelWidth = 234;
  draw();
  assert.ok(labels.includes("110"));
  assert.equal(nodes.get("git-view-work").px, 1);
  assert.equal(nodes.get("git-view-work").fontSize, 13);
  assert.ok(nodes.has("stage-all") && nodes.has("scm-filter"));
  panel.panelWidth = 294;
  draw();
  assert.equal(nodes.get("git-view-work").px, 3);
});

test("the compact Changes view keeps the composer below files and stages only the hovered group", () => {
  const { panel, nodes, labels, requests, draw, work } = fixture();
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
    const index = group === "unstaged" ? 3 : 1;
    assert.equal(nodes.get("git-work").key(index), key);
    work(index).hover();
    draw();
    assert.ok(!nodes.has("discard-" + key));
    assert.ok(nodes.has("more-" + key));
    work(index, 35).click();
    assert.ok(menu.some(x => x.label === "Open in Editor"));
    const discard = menu.find(x => x.label === "Discard Changes…");
    assert.equal(Boolean(discard), group === "unstaged");
    if (discard) {
      discard.act();
      assert.equal(dialogs[0].request.path, "src/main.ts");
      assert.equal(dialogs[0].request.op, "discard");
      assert.match(dialogs[0].detail, /staged changes/);
    }
    assert.ok(nodes.has("stage-" + key));
    work(index, 58).click();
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
  const { panel, nodes, textNodes, requests, draw, work } = fixture();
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
    work(3).hover();
    draw();
    assert.deepEqual(columns(), [46, 13]);
    work(3).leave();
  }
  work(3, 110, { modifiers: { control: true } }).click();
  draw();
  assert.ok(file().children.some(c => c.left === 0 && c.w === 2));
  assert.ok(nodes.has("stage-" + key));
  work(4, 110, { modifiers: { control: true } }).click();
  work(3).hover();
  draw();
  assert.match(nodes.get("stage-" + key).tooltip, /2 selected files/);
  work(3, 58).click();
  assert.deepEqual(Array.from(requests[0].paths), ["src/main.ts", "test/main.ts"]);
});

test("Changes renders only the viewport and keeps Shift and Ctrl selections across 1,200 files at fractional zoom", () => {
  let start = 0, probes = 0;
  const zoom = 1.3, pitch = Math.round(26 * zoom) / zoom;
  const { panel, nodes, draw, work, requests, textNodes } = fixture({ zoom, range: (_id, count) =>
    ({ start, end: Math.min(count, start + 10) }) });
  const files = Array.from({ length: 1200 }, (_, i) => ({ mark: "M", path: "src/" + i + ".ts" }));
  files[500] = { mark: "M", get path() { probes++; return "other/1199.ts"; } };
  panel.status.staged = [];
  panel.status.unstaged = files;
  panel.workScroll = graphScroll(260, 1201 * pitch);
  draw();
  assert.equal(nodes.get("git-work").count, 1201);
  assert.equal(nodes.get("git-work").children.length, 10);
  assert.ok(!nodes.has("scm-file-unstaged/src/1199.ts"));
  work(1, 120, { modifiers: { control: true } }).click();
  start = 1191;
  panel.workScroll.y = start * pitch;
  probes = 0;
  draw();
  const key = "unstaged/src/1199.ts";
  work(1200).hover(); draw();
  assert.equal(probes, 0, "hover and scroll reuse the full path index and count");
  assert.equal(textNodes.get("1199.ts").max_w, "55%", "a duplicate can be off screen");
  assert.equal(nodes.get("git-work").key(1200), key);
  assert.ok(!nodes.has("scm-file-unstaged/src/0.ts"));
  work(1200, 110, { modifiers: { shift: true } }).click();
  draw();
  assert.match(nodes.get("stage-" + key).tooltip, /1200 selected files/);
  work(1199, 110, { modifiers: { control: true } }).click();
  draw();
  work(1200, 58).click();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].op, "stage");
  assert.deepEqual(Array.from(requests[0].paths), files.filter((_, i) => i !== 1198).map(f => f.path));
});

test("Changes keeps buttons, folder folds, filters, double-click and conflict actions on their own rows", () => {
  const { panel, nodes, draw, work, requests } = fixture({ zoom: 2 });
  const opened = [];
  panel.review = (...args) => opened.push(args);
  panel.edit = path => opened.push(["edit", path]);
  panel.resolve = path => opened.push(["resolve", path]);
  panel.menu = m => opened.push(["menu", m.path]);
  panel.folders = true;
  panel.status.staged = [];
  panel.status.unstaged = [
    { path: "src/a.js", mark: "M" }, { path: "lib/a.js", mark: "D" }, { path: "src/b.js", mark: "M" },
  ];
  draw();
  work(1, 34).click();
  assert.deepEqual(Array.from(requests[0].paths), ["src/a.js", "src/b.js"]);
  work(2).click();
  work(3, 110, { click_count: 2 }).click();
  work(5, 110, { click_count: 2 }).click();
  work(5).menu();
  assert.deepEqual(opened, [["work", "src/a.js", "unstaged"], ["edit", "src/b.js"],
    ["work", "lib/a.js", "unstaged"], ["menu", "lib/a.js"]]);
  work(1).click(); draw();
  assert.equal(nodes.get("git-work").count, 4);
  assert.ok(!nodes.has("scm-file-unstaged/src/a.js"));
  assert.equal(panel.selection, null);
  work(0).click(); draw();
  assert.equal(nodes.get("git-work").count, 1);
  panel.filtering = true;
  panel.fileFilter = { value: () => "A.JS" };
  draw();
  assert.equal(nodes.get("git-work").count, 5, "filter temporarily expands folders and groups");
  work(0).hover(); draw();
  work(0, 48).click();
  assert.deepEqual(Array.from(requests[1].paths), ["src/a.js", "lib/a.js"]);
  panel.filtering = false;
  panel.status.unstaged = [{ path: "conflict", mark: "!" }];
  draw();
  work(1, 58).click();
  assert.deepEqual(opened.at(-1), ["resolve", "conflict"]);
  assert.equal(requests.length, 2);
});

test("Changes drops stale button presses on refresh, release over a different row, busy state or checkout change", () => {
  const { panel, work, draw, requests } = fixture();
  panel.review = () => assert.fail("unexpected diff");
  draw();
  work(3).hover(); draw();
  work(3, 58).press();
  work(1).release();
  work(3, 58).press();
  work(3, 125, { pressed_button: "left" }).hover();
  work(3).release();
  const stale = work(3, 58);
  stale.press();
  panel.status.unstaged = [{ path: "replacement.ts", mark: "M" }];
  draw();
  stale.release();
  work(3).hover(); draw();
  panel.busy = "stage";
  work(3, 58).click();
  panel.busy = null;
  panel.pin = { cwd: "/another" };
  work(3, 58).click();
  assert.deepEqual(requests, []);
});

test("scrolling under the pointer updates the hovered action after layout, including below Graph", () => {
  const { panel, draw, work, nodes, cx } = fixture();
  const tick = hoverClock(cx);
  panel.status.staged = [];
  panel.status.unstaged = Array.from({ length: 200 }, (_, i) => ({ path: "file-" + i, mark: "M" }));
  panel.view = "graph";
  panel.sel = { kind: "work" };
  panel.detailHeight = 180;
  panel.workScroll.y = 26 * 100;
  draw();
  work(1).hover(); draw();
  assert.ok(nodes.has("stage-unstaged/file-0"));
  work(1).wheel();
  panel.compactScroll.y = 26 * 4;
  tick(16); draw();
  assert.ok(nodes.has("stage-unstaged/file-4"));
  assert.ok(!nodes.has("stage-unstaged/file-0"));
  work(5).wheel(); work(5).leave();
  tick(32); draw();
  assert.ok(!nodes.has("stage-unstaged/file-4"));
  assert.equal(panel.workScroll.y, 2600);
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
  const stack = side.children.find(n => n.id === "sidebar-content").children.find(n => n.id === "panel-body");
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
  assert.ok(!nodes.has("commit-list-card"));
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
  const { panel, cx, nodes, labels, settle } = fixture({ exec: (_, args) => {
    reads.push(args);
    return new Promise(done => { resolve = done; });
  } });
  const cards = panel.commitCards(), first = "a".repeat(40), last = "b".repeat(40);
  const info = { author: "Alice", email: "a@test", date: "2026-12-23T12:01:00+08:00", message: "Title\n\nBody from history" };
  const row = { sha: first, subject: "Title", parents: [last], info: { ...info, committer: "Alice", address: info.email, committed: info.date } };
  const tick = hoverClock(cx);
  cards.point(row, cx);
  tick(30);
  cards.viewport({}, [row], graphScroll(), 26, () => {});
  assert.equal(nodes.has("commit-list-card"), false);
  tick(50);
  cards.viewport({}, [row], graphScroll(), 26, () => {});
  assert.ok(nodes.has("commit-list-card"));
  assert.ok(labels.includes("Body from history"));
  assert.ok(!labels.some(l => l.includes("undefined")));
  assert.ok(reads[0].includes("--format="));
  resolve({ code: 0, stdout: "3\t1\tfile.js\0" });
  await settle();
  assert.equal(cards.cache.get(first).add, 3);
  panel.details.set(last, { files: [{ path: "app.js", add: 4, del: 3 }] });
  cards.point({ ...row, sha: last }, cx);
  assert.equal(cards.cache.get(last).add, 4, "known counts are ready in the same frame");
  tick(80);
  await settle();
  assert.equal(reads.length, 1);
  assert.equal(cards.cache.get(last).add, 4);
});

function historyRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    sha: String(i).padStart(40, "0"), subject: "Commit " + i, parents: [],
    info: { author: "Alex", email: "", committer: "Alex", address: "", date: "", committed: "",
      message: "Commit " + i + "\n\nBody " + i },
  }));
}

const statsOutput = ids => ids.map(id => id + "\0\n" + (Number(id) + 1) + "\t2\tfile\0").join("");

test("Graph prepares the visible cards in one read and switches their counts in the same frame", async () => {
  const reads = [];
  const { panel, cx, settle, nodes, labels } = fixture({ exec: async (_, args) => {
    reads.push(args);
    return { code: 0, stdout: statsOutput(args.filter(git.oid)) };
  } });
  const rows = historyRows(100), tick = hoverClock(cx);
  rows[0] = { sha: "WORK", parents: [rows[1].sha] };
  panel.details.set(rows[2].sha, { files: [{ add: 6 }, { del: 5 }] });
  panel.commits = rows;
  panel.rows = rows.map(() => ({ lane: 0, color: 1, lines: [] }));
  panel.scroll = graphScroll(260, 2600);
  const render = () => {
    labels.length = 0;
    panel.graph({});
    return nodes.get("git-graph-viewport");
  };
  const viewport = render();
  assert.equal(reads.length, 0);
  viewport.on_size_change({}, cx);
  viewport.on_hover(true, cx);
  await settle();
  assert.equal(reads.length, 1);
  assert.ok(reads[0].includes("--no-walk=unsorted"));
  assert.deepEqual(Array.from(reads[0].filter(git.oid)), rows.slice(1, 12).filter(row => row !== rows[2]).map(row => row.sha));
  for (let i = 1; i < 10; i++) {
    viewport.on_mouse_move({ local_position: { y: 26 * i + 5 } }, cx);
    if (i === 1) tick(75);
    render();
    assert.ok(labels.includes("Body " + i));
    assert.ok(labels.includes(i === 2 ? "2 files changed" : "1 file changed"));
    assert.ok(labels.includes("+" + (i === 2 ? 6 : i + 1)));
    assert.ok(labels.includes(i === 2 ? "−5" : "−2"));
  }
  tick(200);
  assert.equal(reads.length, 1);
});

test("Graph coalesces scrolling while reading counts and falls back on a truncated batch", async () => {
  const jobs = [];
  const { panel, cx, labels, nodes } = fixture({ exec: (_, args) => new Promise(done => jobs.push({ args, done })) });
  const tick = hoverClock(cx), cards = panel.commitCards(), scroll = graphScroll(260, 2600), rows = historyRows(100);
  const draw = () => {
    labels.length = 0;
    cards.viewport({}, rows, scroll, 26, () => {}).id("viewport");
    return nodes.get("viewport");
  };
  const event = { local_position: { y: 8 } };
  draw().on_size_change({}, cx);
  cards.point(rows[0], cx);
  tick(75);
  assert.equal(jobs.length, 1, "the hovered row is already in flight");
  for (const first of [20, 40, 80]) {
    scroll.y = 26 * first;
    draw().on_scroll_wheel(event, cx);
    tick(16);
  }
  const finish = async (i, stdout) => {
    jobs[i].done({ code: 0, stdout });
    await new Promise(resolve => setImmediate(resolve));
  };
  await finish(0, statsOutput(jobs[0].args.filter(git.oid)));
  assert.equal(jobs.length, 2);
  assert.ok(jobs[1].args.includes(rows[80].sha) && !jobs[1].args.includes(rows[40].sha));
  tick(80);
  draw();
  assert.ok(labels.includes("Body 80") && !labels.includes("+1"));
  await finish(1, "truncated");
  assert.equal(jobs.length, 3);
  assert.equal(jobs[2].args.at(-2), rows[80].sha);
  await finish(2, "81\t2\tfile\0");
  draw();
  assert.ok(labels.includes("+81") && labels.includes("1 file changed"));
});

test("a remote Graph sweep switches one popup immediately and only reads stats where the pointer rests", async () => {
  const reads = [];
  const { panel, cx, settle, nodes, labels, popups } = fixture({ exec: async (_, args) => {
    reads.push(args.at(-2));
    return { code: 0, stdout: "4\t2\tfile.js\0" };
  } });
  panel.on = "remote";
  const tick = hoverClock(cx), cards = panel.commitCards(), scroll = graphScroll(260, 520);
  const rows = historyRows(20);
  const draw = expected => {
    nodes.clear();
    labels.length = popups.length = 0;
    cards.viewport({}, rows, scroll, 26, () => {}).id("viewport");
    if (expected == null) return assert.equal(popups.length, 0);
    assert.deepEqual(popups, [nodes.get("commit-list-card")]);
    assert.equal(popups[0].content, nodes.get("commit-card-surface"));
    assert.deepEqual(labels.filter(text => text.startsWith("Body ")), ["Body " + expected]);
    const body = nodes.get("commit-row-" + rows[expected].sha + "-scroll");
    assert.ok(body.children.some(child => child.h === 19), "reserve space for late stats");
  };
  const move = i => nodes.get("viewport").on_mouse_move({ local_position: { y: 26 * i + 10 } }, cx);
  draw(null);
  move(0);
  tick(25);
  move(1);
  tick(50);
  draw(null);
  tick(25);
  await settle();
  draw(1);
  assert.ok(labels.includes("+4"));
  for (let i = 2; i <= 9; i++) {
    move(i);
    draw(i); // No timer or Git completion between movement and this draw.
    assert.ok(!labels.includes("+4"));
    tick(12);
  }
  assert.deepEqual(reads, [rows[1].sha]);
  tick(70);
  await settle();
  draw(9);
  assert.ok(labels.includes("+4"));
  move(1);
  draw(1);
  assert.ok(labels.includes("+4"));
  const viewport = nodes.get("viewport");
  for (let i = 0; i < 3; i++) viewport.on_scroll_wheel({ local_position: { y: 38 } }, cx);
  scroll.y = 104;
  tick(16);
  draw(5);
  cards.cancel();
  tick(200);
  draw(null);
  assert.deepEqual(reads, [rows[1].sha, rows[9].sha]);
});

test("Graph moves only the popup anchor and keeps the header steady across short and long messages", () => {
  const { panel, nodes, cx, labels, popups } = fixture();
  const cards = panel.commitCards(), scroll = graphScroll(520, 1040), tick = hoverClock(cx);
  const rows = historyRows(40);
  for (const [i, row] of rows.entries()) {
    if (i % 2) row.info.message += "\nMore detail".repeat(32);
    panel.details.set(row.sha, { files: [{ add: i, del: 0 }] });
  }
  const show = i => {
    labels.length = popups.length = 0;
    cards.point(rows[i], cx, i);
    if (i === 0) tick(75);
    cards.viewport({}, rows, scroll, 26, () => {});
    assert.equal(popups.length, 1);
    assert.equal(popups[0].anchor, "top_left");
    assert.ok(labels.includes("Commit " + i) && labels.includes("+" + i));
    const anchor = nodes.get("commit-card-anchor");
    assert.equal(anchor.transition.property, "top");
    assert.ok(anchor.transition.duration > 0 && anchor.transition.duration < 70);
    assert.equal(nodes.get("commit-card-surface").transition, undefined);
    return anchor.top;
  };
  const tops = Array.from({ length: 20 }, (_, i) => show(i));
  assert.equal(tops[0], 0);
  assert.equal(tops[8] - tops[7], 26);
  assert.equal(tops[18], tops[19]);
  for (let i = 1; i < tops.length; i++) assert.ok(tops[i] >= tops[i - 1] && tops[i] - tops[i - 1] <= 26);
  scroll.y = 26;
  assert.equal(show(9), tops[8], "scrolling new content under the pointer keeps the same anchor");
});

test("scrolling away before the first hover or leaving during layout never reopens an obsolete card", async () => {
  const reads = [];
  const { panel, cx, settle, nodes } = fixture({ exec: async (_, args) => {
    reads.push(args.at(-2));
    return { code: 1, stdout: "" };
  } });
  const cards = panel.commitCards(), tick = hoverClock(cx), scroll = graphScroll(52, 104);
  const rows = ["WORK", "a".repeat(40), "b".repeat(40), "c".repeat(40)].map(sha => ({ sha }));
  cards.viewport({}, rows, scroll, 26, () => {}).id("viewport");
  const viewport = nodes.get("viewport");
  const event = { local_position: { y: 10 } };
  viewport.on_mouse_move(event, cx);
  viewport.on_scroll_wheel(event, cx);
  scroll.y = 26;
  viewport.on_hover(false, cx);
  tick(120);
  assert.ok(!cards.visible);
  viewport.on_mouse_move(event, cx);
  tick(65);
  viewport.on_scroll_wheel(event, cx);
  scroll.y = 52;
  tick(20);
  assert.ok(!cards.visible);
  tick(75);
  await settle();
  assert.equal(cards.visible.sha, rows[2].sha);
  assert.deepEqual(reads, [rows[2].sha]);
  cards.cancel();
});

test("late responses leave the last hover readable when the pointer moves onto the card", async () => {
  const jobs = [];
  const { panel, cx, settle, nodes, labels } = fixture({ exec: () => new Promise(resolve => jobs.push(resolve)) });
  const cards = panel.commitCards(), first = "a".repeat(40), last = "b".repeat(40);
  const rows = [first, last].map(sha => ({ sha, parents: [], subject: "Subject", author: "Author", day: "Today" }));
  const tick = hoverClock(cx);
  const render = () => cards.viewport({}, rows, graphScroll(), 26, () => {}).id("viewport");
  cards.point(rows[0], cx, 0);
  tick(80);
  cards.point(rows[1], cx, 1);
  tick(80);
  render();
  assert.ok(nodes.get("commit-row-" + last + "-scroll").scrollable);
  assert.ok(labels.includes(last) && labels.includes("Subject") && labels.includes("Author"));
  labels.length = 0;
  nodes.get("viewport").on_hover(false, cx);
  tick(80);
  nodes.get("commit-card-surface").on_hover(true, cx);
  tick(300);
  const result = message => ({ code: 0, stdout: ["A", "", "", "A", "", "", message, ""].join("\0") });
  jobs[1](result("Current message"));
  jobs[0](result("Stale message"));
  await settle();
  render();
  assert.ok(labels.includes("Current message") && !labels.includes("Stale message"));
  assert.ok(nodes.has("commit-row-" + last + "-scroll"));
  assert.ok(!nodes.has("commit-row-" + first + "-scroll"));
  nodes.get("commit-card-surface").on_hover(false, cx);
  tick(180);
  nodes.clear();
  render();
  assert.ok(!nodes.has("commit-list-card"));
});

test("hover accounts for rounded heights deep in history and ignores the pagination row", () => {
  const { panel, nodes, cx } = fixture({ zoom: 1.3 });
  const cards = panel.commitCards();
  const rows = Array.from({ length: 1000 }, (_, i) => ({ sha: String(i).padStart(40, "0") }));
  const step = 34 / 1.3;
  const scroll = { offset: () => ({ y: 990 * step }), viewport_size: () => ({ height: 11 * step }),
    content_size: () => ({ height: 1001 * step }) };
  cards.viewport({}, rows, scroll, 26, () => {}, { more: true }).id("test");
  const move = y => nodes.get("test").on_mouse_move({ local_position: { y } }, cx);
  move(17);
  assert.equal(cards.pointed, rows[990].sha);
  move(9 * 34 + 17);
  assert.equal(cards.pointed, rows[999].sha);
  move(10 * 34 + 17);
  assert.equal(cards.pointed, null);
});

test("the full Git Graph offers the same card from its row and single-line title", () => {
  const { elements, graphHost, nodes, cx, popups } = fixture();
  const tick = hoverClock(cx);
  const { GraphView } = functionsFrom(src("graph-view"), { ...elements, ...graphHost, DISPLAY_LANES: 48,
    VirtualListScrollHandle: { new: () => graphScroll() } }, ["GraphView"]);
  const graph = new GraphView({ root: "/repo" }, () => assert.fail("no Git reads while rendering"));
  const sha = "d".repeat(40);
  graph.selected = { sha, subject: "title", day: "2026-12-22", author: "Alice", parents: [], refs: [], edges: [], node: 0, color: 1 };
  graph.rows = [graph.selected];
  graph.more = false;
  for (const width of [430, 1200]) {
    const render = () => {
      nodes.clear();
      popups.length = 0;
      graph.render({}, { width: () => width, height: () => 650, button: elements.div, paneControls: elements.div });
    };
    render();
    graph.cards.cache.set(sha, null);
    nodes.get("graph-viewport").on_mouse_move({ local_position: { y: 6 } }, cx);
    tick(80);
    render();
    assert.deepEqual(popups, [nodes.get("commit-list-card")]);
    nodes.get("graph-subject").on_hover(true, cx);
    nodes.get("graph-viewport").on_hover(false, cx);
    tick(200);
    render();
    assert.deepEqual(popups, [nodes.get("commit-title-" + sha)]);
    assert.ok(nodes.get("graph-subject").truncated);
    assert.ok(nodes.has(width < 920 ? "graph-details-bottom" : "graph-details-right"));
    graph.cards.cancel();
  }
});

test("opening a Graph file reuses the visible list for that commit and parent only", async () => {
  const { panel, nodes, data, settle, cx, elements, fileRows } = fixture();
  const { tree, side } = gitLayout();
  const sha = "a".repeat(40), parent = "b".repeat(40), other = "c".repeat(40);
  const files = ["docs/guide.md", "src/main.js", "tests/main.test.mjs"].map(path => ({ path, mark: "M" }));
  panel.view = "graph";
  panel.commits = [{ sha, parents: [parent, other], subject: "Update guide", time: 1 }];
  panel.index.set(sha, 0);
  panel.sel = { kind: "commit", sha };
  panel.details.set(sha, { files });
  const viewer = view(src("main"), {
    ...elements, ...fileRows, review, diff, hasSidebarList, SIDEBAR_LIST, layout: () => tree, shared: key => data.get(key),
    settings: () => ({ wsl: "Ubuntu" }), panes: () => [], theme: () => ({}), localStorage: { setItem() {} },
  });
  Object.assign(viewer, { size: { width: 1100 }, pending: {}, viewed: {}, handle: { focus() {} },
    watch() {}, lists() {
      this.groups = [{ id: "files", files }];
      this.cur = { path: this.want.path ?? files[0].path, group: "files" };
    }, list() {}, table() {} });
  panel.pane = (_, req) => viewer.take(req, cx);
  const width = async () => {
    panel.publishList(cx);
    await settle();
    viewer.render(cx);
    return viewer.diffWidth();
  };
  panel.detail({});
  const pick = i => {
    const list = nodes.get("git-changed");
    assert.ok(nodes.has("git-c-" + i));
    list.on_item_click(list.key(i), cx);
  };
  pick(0);
  assert.equal(viewer.want.path, files[0].path);
  assert.equal(commitDiff.lookup(viewer.req, panel.wsl).files, files);
  assert.equal(await width(), 1100);
  assert.ok(!nodes.has("gd-toggle-list") && !nodes.has("gd-graph"));
  assert.match(nodes.get("gd-current-file").tooltip, /Update guide/);
  nodes.get("gd-more").on_open_change(true, cx);
  viewer.render(cx);
  nodes.get("gd-toggle-list").on_click({}, cx);
  assert.equal(viewer.toolsOpen, false);
  assert.equal(await width(), 850);
  pick(1);
  assert.equal(await width(), 850);
  viewer.take({ root: panel.root, source: { kind: "commit", sha, parent: other } }, cx);
  assert.equal(await width(), 850);
  pick(0);
  assert.equal(await width(), 1100);
  side.hidden = true;
  assert.equal(await width(), 850);
  side.hidden = false;
  viewer.take({ root: panel.root, source: { kind: "commit", sha: other, parent } }, cx);
  assert.equal(await width(), 850);
  pick(0);
  assert.equal(await width(), 1100);
  panel.sel.other = other;
  assert.equal(await width(), 850);
  delete panel.sel.other;
  panel.details.set(sha, { loading: true });
  assert.equal(await width(), 850);
  panel.details.set(sha, { files: Array.from({ length: 301 }, (_, i) => ({ path: String(i), mark: "M" })) });
  assert.equal(await width(), 1100, "large commits have a complete sidebar list too");
});

test("Graph, Stash and comparisons can open the last file and ignore clicks from an earlier revision", () => {
  const sha = "d".repeat(40), parent = "e".repeat(40);
  const { panel, nodes, labels, cx } = fixture({ range: (_id, end) => ({ start: end - 7, end }) });
  const opened = [], menus = [];
  panel.pane = (_, req) => opened.push(req);
  panel.menu = menu => menus.push(menu);
  panel.commits = [{ sha, parents: [parent], subject: "Large" }, { sha: parent, parents: [], subject: "Base" }];
  panel.stashes = [{ sha, ref: "stash@{0}", subject: "Stashed" }];
  panel.index.set(sha, 0);
  panel.index.set(parent, 1);
  panel.detailHeight = 120;
  let old;
  for (const [kind, n] of [["commit", 300], ["commit", 301], ["commit", 1200], ["stash", 1200], ["compare", 1200]]) {
    const stash = kind === "stash", pair = kind === "compare";
    panel.view = stash ? "refs" : "graph";
    panel.sel = { kind: pair ? "commit" : kind, sha, other: pair ? parent : null };
    const files = Array.from({ length: n }, (_, i) => ({ path: "src/" + i, mark: "M", add: 2, del: 1 }));
    if (stash) Object.assign(files.at(-1), { untracked: true, mark: "U" });
    panel.details.set(pair ? parent + ".." + sha : sha, { files });
    nodes.clear(); labels.length = 0;
    panel.detail({});
    assert.ok(labels.includes(n + " files") && labels.includes("+" + (n * 2)) && labels.includes("−" + n));
    assert.ok(!labels.some(label => label.startsWith("and ")));
    const list = nodes.get("git-changed"), key = list.key(n - 1);
    assert.equal(list.count, n);
    assert.equal(list.children.length, 7);
    assert.ok(!nodes.has("git-c-0") && nodes.has("git-c-" + (n - 1)));
    if (old) {
      const before = opened.length;
      old.on_item_click(old.key(0), cx);
      old.on_item_secondary_click(old.key(0), {}, cx);
      assert.equal(opened.length, before);
      assert.equal(menus.length, before);
    }
    list.on_item_click(key, cx);
    list.on_item_secondary_click(key, {}, cx);
    assert.equal(opened.at(-1).source.kind, kind);
    assert.equal(opened.at(-1).group, stash ? "untracked" : null);
    assert.equal(opened.at(-1).path, files.at(-1).path);
    assert.equal(menus.at(-1).path, files.at(-1).path);
    old = list;
  }
});

test("the standalone Diff list renders only the requested range and selects the right side of a partially staged file", () => {
  const { elements, graphHost, fileRows, nodes, cx, labels } = fixture({ range: (_id, end) => ({ start: end - 6, end }) });
  const viewer = view(src("main"), { ...elements, ...graphHost, ...fileRows, review });
  const files = Array.from({ length: 1200 }, (_, i) => ({ path: "src/" + i + ".js", mark: "M" }));
  const picked = [];
  Object.assign(viewer, { viewed: {}, req: { root: "/repo", source: { kind: "work" } }, handle: { focus() {} },
    fileScroll: graphScroll(), select: file => picked.push(file), groups: [
      { id: "staged", label: "Staged", files }, { id: "unstaged", label: "Unstaged", files: [files.at(-1)] },
    ] });
  viewer.list({});
  const list = nodes.get("gd-files");
  assert.equal(list.count, 1203);
  assert.equal(list.children.length, 6);
  assert.ok(labels.includes("Unstaged") && !labels.includes("0.js"));
  for (const i of [1200, 1201, 1202]) list.on_item_click(list.key(i), cx);
  assert.deepEqual(picked.map(f => [f.group, f.path]), [["staged", "src/1199.js"], ["unstaged", "src/1199.js"]]);
  viewer.groups = [{ id: "files", files }];
  viewer.list({});
  list.on_item_click(list.key(1200), cx);
  assert.equal(picked.length, 2);
  const flat = nodes.get("gd-files");
  assert.equal(flat.count, 1200);
  flat.on_item_click(flat.key(1199), cx);
  assert.equal(picked.at(-1).group, "files");
  assert.equal(picked.at(-1).path, "src/1199.js");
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

function diffPane(kind, zoom = 1) {
  const { elements, graphHost, fileRows, nodes, labels, textNodes, cx, settle } = fixture({ zoom });
  const panes = () => [{ tab: "a", mod: "git-diff" }, { tab: "a", mod: "terminal" }];
  const viewer = view(src("main"), {
    ...elements, ...graphHost, ...fileRows, review, diff, wrap, syntax, panes, SIDEBAR_LIST, hasSidebarList, layout: () => null,
    checking: () => false,
    shared: () => null, theme: () => ({}), settings: () => ({ zoom }), localStorage: { setItem() {} },
  });
  const path = "src/components/index.ts", group = kind === "work" ? "unstaged" : "files";
  const sha = "a".repeat(40), parent = "b".repeat(40);
  const rows = [1, 3].map(old => ({ kind: "hunk", old, next: old, hunk: 0 }));
  const edits = rows.map((_, i) => ({ hunk: 0, start: i, end: i, add: 1, del: 1 }));
  const doc = { unified: rows, split: rows, active: 0, hunks: [{ next: 1 }], widest: 8,
    edits: { unified: edits, split: edits } };
  if (kind === "work") doc.stage = { patches: [true], staged: false };
  Object.assign(viewer, {
    tab: "a", titled: true, mode: "split", listHidden: true, pending: {}, viewed: {}, handle: { focus() {} },
    req: { root: "/repo", source: { kind, sha, parent, from: parent, to: sha, title: "Update components" } },
    groups: [{ id: group, files: [{ path, mark: "M", add: 5, del: 4 }, { path: "next.ts", mark: "A" }] }],
    cur: { path, group }, scroll: { ...graphScroll(), scroll_to_item() {} }, doc,
  });
  const draw = width => {
    nodes.clear();
    labels.length = 0;
    viewer.size = { width: width * zoom, height: 600 * zoom };
    viewer.render(cx);
  };
  return { viewer, doc, draw, nodes, labels, textNodes, cx, settle };
}

test("Changes and Graph put the file, revisions and change controls on one toolbar above the code", () => {
  for (const kind of ["work", "commit", "compare"]) {
    const { viewer, doc, draw, nodes, labels, textNodes, cx } = diffPane(kind);
    const ends = kind === "work" ? "Index → Working Tree" : "bbbbbbbb → aaaaaaaa";
    for (const mode of ["split", "unified"]) {
      viewer.mode = mode;
      draw(1100);
      const toolbar = nodes.get("gd-toolbar");
      assert.equal(toolbar.h, 36);
      assert.equal(nodes.get("git-diff").children.length, 2, "one toolbar and one body");
      assert.ok(nodes.has("gd-rows") && nodes.has("gd-overview"));
      for (const id of ["current-file", "revisions", "up", "down", "change-count", "whole", "unified", "split"])
        assert.ok(toolbar.children.includes(nodes.get("gd-" + id)), id);
      for (const id of ["gd-graph", "gd-work", "gd-toggle-list", "gd-title", "gd-actions"])
        assert.ok(!nodes.has(id), id);
      assert.ok(nodes.has("gd-zoom") && nodes.has("gd-close-pane"));
      assert.equal(labels.filter(label => label === ends).length, 1);
      assert.ok(labels.includes("+5") && labels.includes("−4"));
      assert.ok(textNodes.get("index.ts").text_ellipsis_middle);
      assert.equal(nodes.has("gd-stage"), kind === "work");
      assert.equal(nodes.has("gd-stage-edit"), kind === "work");
      nodes.get("gd-down").on_click({}, cx);
      assert.equal(doc.active, 1);
      nodes.get("gd-up").on_click({}, cx);
      assert.equal(doc.active, 0);
    }
    let picked = 0;
    viewer.pickFile = () => { picked++; };
    nodes.get("gd-current-file").on_click({}, cx);
    assert.equal(picked, 1);
  }
});

test("narrow and zoomed diffs keep uncommon actions in the menu and preserve staging targets", () => {
  const { viewer, doc, draw, nodes, cx } = diffPane("work", 2);
  const applied = [];
  viewer.stageHunk = (source, hunk, context, edit) => {
    assert.equal(source, doc);
    assert.equal(context, cx);
    applied.push([hunk, edit]);
  };
  doc.active = 1;
  for (const width of [320, 450, 600, 1100]) {
    draw(width);
    assert.equal(nodes.get("gd-toolbar").h, 36);
    assert.ok(nodes.get("gd-current-file").tooltip.includes("Index → Working Tree"));
    assert.equal(nodes.has("gd-mode"), width < 540);
    assert.equal(nodes.has("gd-stage"), width >= 550);
    assert.equal(nodes.has("gd-stage-edit"), width >= 680);
    for (const id of ["gd-stage", "gd-stage-edit"]) {
      if (!nodes.has(id)) {
        nodes.get("gd-more").on_open_change(true, cx);
        draw(width);
        assert.ok(nodes.has("gd-graph") && nodes.has("gd-actions") && nodes.has("gd-history"));
      }
      nodes.get(id).on_click({}, cx);
      assert.equal(viewer.toolsOpen, false);
      draw(width);
    }
    assert.deepEqual(applied.splice(0), [[0, null], [0, 1]]);
  }
  doc.stage.staged = true;
  draw(1100);
  assert.match(nodes.get("gd-stage").tooltip, /Unstage Hunk/);
  doc.stage = null;
  doc.edits.split.pop();
  doc.active = 0;
  draw(1100);
  assert.ok(!nodes.has("gd-up") && !nodes.has("gd-down") && !nodes.has("gd-stage"));
});

test("Changes and Graph filter whitespace in the menu and restore all rows without reloading a patch", () => {
  for (const kind of ["work", "commit", "compare"]) {
    const { viewer, doc, draw, nodes, labels, cx } = diffPane(kind);
    Object.assign(doc, diff.parse("@@ -1 +1 @@\n-\treturn 1\n+    return 1  \n"),
      { expanded: new Map(), styles: new Map(), baseWidth: 18 });
    viewer.buildRows(doc);
    const original = doc.unified;
    viewer.gitOf = viewer.open = () => assert.fail("toggling a display option must not read Git");
    for (const [mode, width] of [["unified", 460], ["split", 1100]]) {
      viewer.mode = mode;
      draw(width);
      assert.ok(nodes.has("gd-rows") && !nodes.has("gd-ignore-whitespace"));
      nodes.get("gd-more").on_open_change(true, cx);
      draw(width);
      nodes.get("gd-ignore-whitespace").on_click({}, cx);
      draw(width);
      assert.ok(viewer.ignoreWhitespace && !viewer.toolsOpen);
      assert.ok(labels.includes("Only whitespace changed.") && !nodes.has("gd-rows"));
      assert.ok(!nodes.has("gd-stage") && !nodes.has("gd-overview"));
      assert.match(nodes.get("gd-more-button").tooltip, /Ignoring whitespace/);
      nodes.get("gd-show-all").on_click({}, cx);
      draw(width);
      assert.equal(viewer.ignoreWhitespace, false);
      assert.deepEqual(doc.unified, original);
      assert.ok(nodes.has("gd-rows"));
    }
  }
});

test("filtered navigation tracks original lines and staging is available only for fully visible hunks", () => {
  const { viewer, doc, draw, nodes, cx } = diffPane("work");
  Object.assign(doc, diff.parse("@@ -1 +1 @@\n-x\n+ x\n@@ -10,3 +10,3 @@\n-a\n+ a\n b\n-c\n+d\n@@ -22 +22 @@\n-y\n+z\n"),
    { expanded: new Map(), styles: new Map(), baseWidth: 10, active: 2 });
  doc.stage.patches = [true, true, true];
  const staged = [];
  viewer.stageHunk = (_, hunk, _cx, selected) => staged.push([hunk, selected]);
  viewer.buildRows(doc);
  draw(1100);
  viewer.command("ignore-whitespace", cx);
  draw(1100);
  assert.equal(doc.active, 0);
  assert.deepEqual(viewer.changes().map(e => e.hunk), [1, 2]);
  for (const reverse of [false, true]) {
    doc.stage.staged = reverse;
    draw(1100);
    assert.ok(nodes.has("gd-show-whitespace") && !nodes.has("gd-stage") && !nodes.has("gd-stage-edit"));
    viewer.command("stage-edit", cx);
    viewer.command("stage-change", cx);
    assert.deepEqual(staged, []);
  }
  viewer.command("next-change", cx);
  draw(1100);
  nodes.get("gd-stage").on_click({}, cx);
  assert.deepEqual(staged, [[2, null]]);
  viewer.command("prev-change", cx);
  draw(1100);
  nodes.get("gd-show-whitespace").on_click({}, cx);
  draw(1100);
  assert.equal(doc.active, 2);
  nodes.get("gd-stage-edit").on_click({}, cx);
  assert.deepEqual(staged, [[2, null], [1, 1]]);
});

test("image layout, file history and empty diffs keep their controls without a second file bar", () => {
  const { viewer, doc, draw, nodes, labels, cx } = diffPane("commit");
  viewer.doc = { pictures: [{ asset: "a", width: 120, height: 20 }, { asset: "b", width: 120, height: 20 }] };
  draw(900);
  assert.ok(nodes.has("gd-slider") && !nodes.has("gd-whole"));
  nodes.get("gd-slider").on_click({}, cx);
  assert.equal(viewer.layout(), "slider");
  viewer.doc = doc;
  viewer.before = viewer.req;
  viewer.req = { root: "/repo", source: { kind: "history", path: viewer.cur.path } };
  viewer.stepId = "one";
  viewer.hist = { rows: [{ id: "one", subject: "First change" }, { id: "two" }] };
  draw(900);
  assert.ok(nodes.has("gd-back") && nodes.has("gd-current-step") && !nodes.has("gd-viewed"));
  assert.ok(labels.includes("First change"));
  viewer.doc = viewer.cur = null;
  viewer.groups = [];
  draw(310);
  assert.equal(nodes.get("gd-toolbar").h, 36);
  assert.ok(nodes.has("gd-title") && nodes.has("gd-close-pane") && !nodes.has("gd-stage"));
});

function sideBySide(zoom = 1) {
  const pane = diffPane("work", zoom);
  const { doc, draw, nodes, cx } = pane;
  const line = { text: "x".repeat(70), n: 1, kind: " " };
  doc.split = [{ left: line, right: line }, ...doc.split];
  doc.styles = new Map();
  doc.widest = line.text.length;
  const grip = () => nodes.get("gd-split-grip");
  const paint = () => draw(1013); // 1000 content pixels, a 3px divider and a 10px ruler.
  const press = (click_count = 1) => {
    grip().on_mouse_down({ position: { x: 1500 }, click_count }, cx);
    paint();
  };
  const move = (dx, pressed_button = "left") => {
    grip().on_window_mouse_move({ position: { x: 1500 + dx }, pressed_button }, cx);
    paint();
  };
  const release = dx => {
    grip().on_window_mouse_up({ position: { x: 1500 + dx } }, cx);
    paint();
  };
  return { ...pane, grip, paint, press, move, release };
}

test("the split grip follows a zoomed pointer and wraps identical lines independently", () => {
  const { viewer, nodes, grip, draw, paint, press, move, release, cx } = sideBySide(2);
  viewer.wrap = true;
  const widths = () => nodes.get("gd-rows").children[0].children.map(c => c.w);
  paint();
  assert.deepEqual(widths(), [500, 3, 500]);
  assert.ok(grip().cursor_col_resize);
  assert.equal(grip().on_window_mouse_move, undefined);
  assert.equal(viewer.drawn.plan.starts[1], 2);
  let stopped = false;
  cx.stop_propagation = () => { stopped = true; };
  press();
  assert.ok(stopped);
  move(400);
  assert.deepEqual(widths(), [700, 3, 300]);
  assert.equal(grip().left + grip().w / 2, 701.5);
  const [left, right] = viewer.drawn.plan.ends[0];
  assert.equal(left, null);
  assert.deepEqual(Array.from(right), [34, 68, 70]);
  assert.equal(viewer.drawn.plan.starts[1], 3);
  release(400);
  assert.equal(grip().on_window_mouse_move, undefined);
  draw(513);
  assert.deepEqual(widths(), [350, 3, 150], "keep the ratio after a resize");
  viewer.mode = "unified";
  paint();
  assert.ok(!grip());
  viewer.mode = "split";
  paint();
  assert.deepEqual(widths(), [700, 3, 300]);
  press(2);
  assert.deepEqual(widths(), [500, 3, 500]);
  assert.equal(viewer.drawn.plan.starts[1], 2);
});

test("both code panes share the narrower pane's scroll range and stay usable at the drag limits", () => {
  const { viewer, doc, nodes, grip, paint, press, move, release } = sideBySide();
  viewer.wrap = false;
  doc.widest = 55;
  paint();
  assert.ok(!nodes.has("gd-split-x"));
  press();
  move(-200);
  const [left, , right] = nodes.get("gd-rows").children[0].children;
  const range = side => side.children.at(-1).children.at(-1).w - side.w + 44;
  const overflow = nodes.get("gd-split-x").children.at(-1).w - 1013;
  assert.ok(overflow > 0);
  for (const side of [left, right]) assert.ok(Math.abs(range(side) - overflow) < 0.001);
  move(-4000);
  const min = viewer.splitLayout().min;
  assert.equal(viewer.splitLayout().left, min);
  assert.ok(min > 44);
  release(4000);
  assert.ok(Math.abs(viewer.splitLayout().right - min) < 0.001);
  press();
  move(-200);
  const last = grip().left;
  move(100, null);
  assert.equal(grip().left, last, "a missed mouse-up ends the drag without jumping");
  assert.ok(!viewer.splitDrag);
});

test("changing the file list during a drag cancels stale pointer events and preserves the preferred ratio", () => {
  const { viewer, grip, draw, paint, press, move, cx } = sideBySide();
  paint();
  press();
  move(100);
  const stale = grip().on_window_mouse_move;
  viewer.listHidden = false;
  paint();
  assert.equal(viewer.splitDrag, null);
  assert.equal(grip().left, 447, "the 250px list is outside the two code columns");
  stale({ position: { x: 2000 }, pressed_button: "left" }, cx);
  assert.equal(viewer.splitRatio, 0.6);
  draw(200);
  assert.ok(!grip(), "the two minimum widths leave no room to drag");
  draw(1263);
  assert.equal(grip().left, 597);
});

test("large split diffs reflow once after release and keep the same logical row at the top", async () => {
  const { viewer, doc, paint, press, move, release, settle } = sideBySide();
  doc.split = Array(241).fill(doc.split[0]);
  viewer.wrap = true;
  const positions = [];
  viewer.scroll.scroll_to_item = i => positions.push(i);
  paint();
  await settle();
  paint();
  const plan = viewer.drawn.plan;
  assert.equal(plan.starts[10], 20);
  viewer.scroll.y = plan.starts[10] * viewer.drawn.height;
  positions.length = 0;
  press();
  for (const delta of [100, 150, 200]) {
    move(delta);
    assert.equal(viewer.wrapJob, null);
    assert.equal(viewer.drawn.plan, plan);
  }
  release(200);
  assert.ok(viewer.wrapJob);
  await settle();
  paint();
  assert.equal(viewer.drawn.plan.starts[10], 30);
  assert.deepEqual(positions, [30]);
});

test("split pictures can resize without changing the image slider", () => {
  const { viewer, grip, paint, press, move, release, nodes } = sideBySide();
  viewer.doc = { pictures: ["old", "new"].map(asset => ({ asset, width: 800, height: 400 })) };
  viewer.reveal = 0.2;
  paint();
  const start = grip().left;
  press();
  move(100);
  release(100);
  assert.equal(grip().left, start + 100);
  viewer.imageSlider = true;
  paint();
  assert.ok(nodes.has("gd-image-slider") && !grip());
  assert.equal(viewer.reveal, 0.2);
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
