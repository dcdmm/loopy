import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as graph from "../mods/git-diff/graph.js";
import * as diff from "../mods/git-diff/diff.js";
import * as commitDiff from "../mods/git-diff/commit-diff.js";
import * as workDiff from "../mods/git-diff/work-diff.js";
import * as wrap from "../mods/git-diff/wrap.js";
import * as review from "../mods/git-diff/review.js";
import * as syntax from "../mods/git-diff/syntax.js";
import { events, functionsFrom, view } from "./mod-view.mjs";

const src = path => new URL("../mods/" + path + ".js", import.meta.url);
const sha = i => String(i).repeat(40);
const log = (id, parents = [], refs = "", subject = "Edit") =>
  [sha(id), parents.map(sha).join(" "), "林", "2026-11-11", refs, subject].join("\0") + "\0";
const history = log(4, [3, 2], "HEAD -> refs/heads/main, tag: refs/tags/v1", "Merge · 测试")
  + log(3, [1]) + log(2, [1], "refs/heads/story, refs/remotes/origin/story") + log(1);
const commits = graph.parseLog(history);

test("graph parses NUL-separated decorations, merge parents and full SHAs only", () => {
  const args = graph.logArgs(true, 120);
  assert.ok(args.includes("--all") && args.includes("--topo-order") && args.includes("--max-count=121"));
  assert.equal(graph.logArgs(false, 120).at(-2), "HEAD");
  assert.deepEqual(commits[0].parents, [sha(3), sha(2)]);
  assert.equal(commits[0].subject, "Merge · 测试");
  assert.deepEqual(commits.flatMap(c => c.refs.map(ref => ref.type)), ["head", "tag", "branch", "remote"]);
  assert.deepEqual(graph.parseLog(""), []);
  assert.throws(() => graph.parseLog(history.replace(sha(3), "--output=unexpected")));
  assert.throws(() => graph.source(commits[0], "--output=unexpected"));
  assert.throws(() => graph.source(commits[0], null, 9));
  assert.equal(graph.parseLog(log(1).replace(sha(1), "a".repeat(64)))[0].sha.length, 64);
});

test("branch edges leave a merge, continue across rows, and join at the actual common ancestor", () => {
  const { rows, width } = graph.tracks(commits);
  assert.equal(width, 2);
  assert.deepEqual(rows.map(r => r.node), [0, 0, 1, 0]);
  assert.deepEqual(rows[0].edges.map(e => [e.from, e.to]), [[0, 0], [0, 1]]);
  assert.deepEqual(rows[3].edges.map(e => [e.from, e.to]), [[0, 0], [1, 0]]);
  for (let i = 0; i < rows.length - 1; i++) {
    const exit = rows[i].edges.filter(e => e.half !== "top").map(e => [e.to, e.color]).sort();
    const enter = rows[i + 1].edges.filter(e => e.half !== "bottom").map(e => [e.from, e.color]).sort();
    assert.deepEqual(exit, enter);
  }
  assert.equal(graph.tracks(graph.parseLog(log(1) + log(2))).width, 1);
});

test("opening a merge against another parent and comparing arbitrary commits keep distinct review marks", () => {
  const first = graph.source(commits[0]), second = graph.source(commits[0], null, 1);
  assert.deepEqual(review.sourceEnds(first), [sha(3), sha(4)]);
  assert.deepEqual(review.sourceEnds(second), [sha(2), sha(4)]);
  assert.notEqual(review.sourceKey(first), review.sourceKey(second));
  assert.deepEqual(review.sourceEnds(graph.source(commits[2], sha(3))), [sha(3), sha(2)]);
  assert.deepEqual(review.sourceEnds(graph.source(commits[3])), [null, sha(1)]);
});

const handles = { new: () => ({ scroll_to_item() {} }) };
const fileRecord = (path, add, del) => `:100644 100644 abcdef0 1234567 M\0${path}\0${add}\t${del}\t${path}\0`;
const graphView = (git, root = "C:/test path") => {
  const Graph = functionsFrom(src("git-diff/graph-view"), {
    ...graph, commitDiff, settings: () => ({}), VirtualListScrollHandle: handles,
  }, ["GraphView"]).GraphView;
  return new Graph({ root, on: null }, git);
};

test("graph selection, base, comparison and merge parent drive read-only Git commands", async () => {
  const calls = [], ask = [], { cx, settle } = events();
  const graph = graphView(async args => {
    calls.push(args);
    return { code: 0, stdout: args[0] === "log" ? history : fileRecord("目录/file.ts", 3, 1) };
  });
  const cmd = name => graph.command(name, cx, { take: r => ask.push(r) });
  graph.refresh(cx);
  await settle();
  assert.equal(graph.selected.sha, sha(4));
  assert.equal(graph.files[0].path, "目录/file.ts");
  cmd("parent"); await settle();
  assert.deepEqual(Array.from(calls.at(-1)).slice(-3), [sha(2), sha(4), "--"]);
  cmd("base"); cmd("open"); await settle();
  assert.equal(ask.length, 0);
  cmd("next"); await settle(); cmd("open");
  assert.deepEqual(review.sourceEnds(ask[0].source), [sha(4), sha(3)]);
  assert.equal(ask[0].root, "C:/test path");
  cmd("base"); graph.select(graph.rows.at(-1), cx); await settle();
  assert.equal(calls.at(-1)[0], "diff-tree");
  assert.ok(calls.at(-1).includes("--root"));
  assert.ok(calls.every(args => ["log", "diff", "diff-tree"].includes(args[0])));
});

test("out-of-order reads cannot display the previous commit's file list", async () => {
  const jobs = [], { cx, settle } = events();
  const g = graphView(() => new Promise(resolve => jobs.push(resolve)), "/out-of-order");
  g.select(commits[0], cx);
  g.select(commits[1], cx);
  jobs[1]({ code: 0, stdout: fileRecord("new.js", 2, 0) });
  jobs[0]({ code: 0, stdout: fileRecord("old.js", 1, 0) });
  await settle();
  assert.equal(g.files[0].path, "new.js");
});

test("full graph appends 100 at a time without reloading selection and restarts across a moving boundary", async () => {
  const { cx, settle } = events(), calls = [];
  let histories = Array.from({ length: 225 }, (_, i) =>
    [i.toString(16).padStart(40, "0"), "", "test", "2026-01-01", "", String(i)].join("\0") + "\0");
  const g = graphView(async args => {
    calls.push(args);
    if (args[0] !== "log") return { code: 0, stdout: "" };
    const offset = Number(args.find(a => a.startsWith("--skip="))?.slice(7) ?? 0);
    assert.ok(args.includes("--max-count=101"));
    return { code: 0, stdout: histories.slice(offset, offset + 101).join("") };
  });
  g.refresh(cx);
  await settle();
  assert.equal(g.rows.length, 100);
  const first = g.selected.sha;
  Object.assign(g.scroll, { content_size: () => ({ height: 3200 }), viewport_size: () => ({ height: 360 }), offset: () => ({ y: 2700 }) });
  g.nearEnd(cx);
  g.nearEnd(cx);
  await settle();
  assert.equal(g.rows.length, 200);
  assert.equal(g.selected.sha, first);
  assert.equal(calls.filter(a => a[0] !== "log").length, 1);
  assert.ok(calls.at(-1).includes("--skip=100"));
  histories = [log(8), ...histories];
  g.command("more", cx);
  await settle();
  assert.ok(calls.some(a => a.includes("--skip=200")));
  assert.equal(g.rows.length, 100);
  assert.equal(g.rows[0].sha, sha(8));
  for (let i = 0; i < 2; i++) { g.command("more", cx); await settle(); }
  assert.equal(g.rows.length, 226);
  assert.equal(new Set(g.rows.map(r => r.sha)).size, 226);
  assert.equal(g.more, false);
});

const patch = [
  "@@ -1,5 +1,6 @@ demo",
  " same",
  "-const label = 'old';",
  "+const prefix = 3;",
  "+const label = 'new';",
  " steady",
  "-return oldValue;",
  "+return newValue;",
  " end",
].join("\n");

function commitPane(wsl, gitOf, sh) {
  const p = view(src("git-diff/main"), { commitDiff, workDiff, diff, wrap, review, syntax, sh, settings: () => ({ wsl }) });
  return Object.assign(p, { pending: {}, viewed: {}, scroll: handles.new(), splitScroll: handles.new(), watch() {}, gitOf });
}

test("diff redraws reuse the current file order and keep viewed marks separate across sides and refreshes", () => {
  const p = commitPane(), path = "same.ts", files = [{ path, mark: "M", add: 2 }];
  p.req = { root: "/repo", source: { kind: "work" } };
  p.groups = [{ id: "staged", files }, { id: "unstaged", files }];
  p.cur = { group: "unstaged", path };
  p.doc = { sum: "one" };
  p.select = f => { p.cur = { group: f.group, path: f.path }; };
  const list = p.all();
  assert.equal(p.position(), 1);
  assert.equal(p.file(), list[1]);
  assert.equal(p.viewedCount(), 0);
  p.mark();
  assert.equal(p.viewedCount(), 1);
  assert.equal(p.file(), list[0]);
  assert.equal(p.position(), 0);
  p.mark();
  assert.equal(p.viewedCount(), 2);
  p.mark();
  assert.equal(p.viewedCount(), 1);
  assert.equal(p.all(), list);
  p.groups = [{ id: "unstaged", files: [{ path, mark: "M", add: 3 }] }];
  p.prune();
  assert.equal(p.file(), null);
  assert.notEqual(p.all(), list);
  assert.equal(p.viewedCount(), 0);
  assert.deepEqual(p.viewed, {});
});

test("history counts and shared branch review marks stay live when a file remains selected", async () => {
  const p = commitPane(null, async () => ({ code: 0, stdout: patch }));
  const path = "one.ts";
  p.req = { root: "/repo", source: { kind: "history", path } };
  p.groups = [{ id: "files", files: [{ path, mark: "M" }] }];
  p.cur = { group: "files", path };
  p.step = () => null;
  assert.equal(p.file().add, undefined);
  await p.open(events().cx, true);
  assert.equal(p.file().add, 3);
  p.req = { root: "/repo", source: { kind: "branch" } };
  p.groups = [{ id: "files", files: [{ path, signature: "rev1" }] }];
  p.range = { incremental: false };
  assert.equal(p.viewedCount(), 0);
  p.reviewState = { viewed: { [p.reviewFileKey(p.file())]: "rev1" } };
  assert.equal(p.viewedCount(), 1);
  p.reviewState = {};
  assert.equal(p.viewedCount(), 0);
});

test("a WSL click consumes just its own worktree patch and refresh never reuses it", async () => {
  const { cx, settle } = events(), calls = [], batches = [];
  const p = commitPane("Ubuntu", async (_, args) => {
    calls.push(args);
    return { code: 0, stdout: patch.replace("demo", "fallback") };
  }, async args => {
    batches.push(args);
    return { code: 0, stdout: ["", "", "M\0a.ts\0", "3\t2\ta.ts\0", "", "refs/heads/main\n", sha(1) + "\n",
      patch.replace("demo", "batch " + batches.length), ""].join("\0\0\n") };
  });
  const req = { root: "/repo", source: { kind: "work" }, path: "a.ts", group: "unstaged" };
  p.take(req, cx);
  await settle();
  assert.equal(p.doc.hunks[0].note, "batch 1");
  assert.equal(p.workHead.branch, "main");
  assert.equal(calls.length, 0);
  p.lists(cx);
  await settle();
  assert.equal(p.doc.hunks[0].note, "batch 2");
  p.take({ ...req, group: "staged" }, cx);
  await settle();
  assert.equal(p.doc.hunks[0].note, "fallback");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includes("--cached"), false);
});

test("only a local WSL request starts a reader, refreshes cannot extend its life", async () => {
  const { cx, settle } = events(), reads = [];
  const output = ["", "", "M\0a.ts\0", "3\t2\ta.ts\0", "", "", "", patch, ""].join("\0\0\n");
  let batches = 0, direct = 0;
  const p = commitPane("Ubuntu", async () => { direct++; return { code: 0, stdout: "" }; },
    async () => { batches++; return { code: 0, stdout: output }; });
  p.workReader = { close() {}, async read(_cx, scope, root, startup, args) {
    reads.push([JSON.parse(scope), root, startup[0], Array.from(args)]);
    return output;
  } };
  const req = { root: "/repo", source: { kind: "work" }, path: "a.ts", group: "unstaged" };
  p.take(req, cx);
  await settle();
  assert.equal(p.doc.hunks.length, 1);
  assert.equal(batches, 0);
  p.lists(cx);
  await settle();
  assert.equal(batches, 1);
  p.take({ ...req, on: "ssh" }, cx);
  await settle();
  assert.equal(direct, 7);
  assert.deepEqual(reads, [[["Ubuntu", "/repo"], "/repo", "work", ["unstaged", "a.ts"]]]);
});

test("next and previous worktree files request only a patch and fall back to the right side", async () => {
  const { cx, settle } = events(), requests = [], direct = [];
  const p = commitPane("Ubuntu", async (_, args) => {
    direct.push(args);
    return { code: 0, stdout: patch };
  });
  p.workReader = { async read(_cx, scope, root, launch, args) {
    requests.push(Array.from(args));
    return requests.length === 1 ? patch : undefined;
  } };
  p.req = { root: "/repo", source: { kind: "work" } };
  const path = "same.ts", files = [{ path, mark: "M" }];
  p.groups = [{ id: "staged", files }, { id: "unstaged", files }];
  p.cur = { group: "staged", path };
  p.stepFile(1, cx);
  await settle();
  assert.equal(p.doc.hunks.length, 1);
  assert.equal(direct.length, 0);
  p.stepFile(-1, cx);
  await settle();
  assert.equal(p.doc.hunks.length, 1);
  assert.ok(direct[0].includes("--cached"));
  assert.equal(direct[0].at(-1), path);
  p.req.on = "ssh";
  p.stepFile(1, cx);
  await settle();
  assert.equal(direct[1].includes("--cached"), false);
  assert.deepEqual(requests, [["unstaged", path, "patch"], ["staged", path, "patch"]]);
});

test("a warmed commit opens before the previous request finishes and whole-file mode still reads Git", async () => {
  const { cx, settle } = events(), wsl = "Ubuntu", calls = [], path = "new.js";
  const req = { root: "/fast", source: graph.source(commits[0]), path };
  const stdout = `diff --git a/${path} b/${path}\n${patch}\n`;
  const files = [{ path, mark: "M", add: 3, del: 2 }];
  commitDiff.remember(req, wsl, files, async () => ({ code: 0, stdout }), cx);
  await settle();
  let finish;
  const p = commitPane(wsl, async (_, args) => {
    calls.push(args);
    if (calls.length === 1) return new Promise(resolve => { finish = resolve; });
    return { code: 0, stdout };
  });
  p.take({ ...req, path: "old.js", source: graph.source(commits[1]) }, cx);
  p.take(req, cx);
  assert.equal(p.cur.path, path);
  assert.equal(p.doc.hunks.length, 1);
  assert.equal(calls.length, 1, "clicking the prepared file makes no Git calls");
  finish({ code: 0, stdout: fileRecord("old.js", 1, 0) });
  await settle();
  assert.equal(p.cur.path, path);
  assert.equal(p.listing, false);
  assert.equal(p.error, null);
  p.whole = true;
  await p.open(cx, false);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes("-U100000"));
  assert.equal(calls[1].at(-1), path);
  assert.equal(p.doc.note, null);
});

test("a missing background diff needs just one file read and incomplete lists are never reused", async () => {
  const { cx, settle } = events(), wsl = "Ubuntu", calls = [], path = "file.txt";
  const req = { root: "/fallback", source: graph.source(commits[0]), path };
  await assert.rejects(commitDiff.readFiles(async () => ({ code: 0, stdout: fileRecord(path, 1, 1).split("\t")[0] }), req.source));
  await assert.rejects(commitDiff.readFiles(async () => ({ code: 0, stdout: ":100644 100644 a b M\0file.txt\0" }), req.source));
  const files = [path, "next.txt"].map(path => ({ path, mark: "M", add: 1, del: 1 }));
  commitDiff.remember(req, wsl, files, async () => ({ code: 1 }), cx);
  await settle();
  const p = commitPane(wsl, async (_, args) => {
    calls.push(args);
    return { code: 0, stdout: patch.replace("demo", args.at(-1)) };
  });
  p.take(req, cx);
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at(-1), path);
  assert.equal(p.doc.hunks.length, 1);
  p.take({ ...req, path: "next.txt" }, cx);
  assert.equal(p.doc, null, "never show the previous patch under the new filename");
  p.take({ ...req, path: "next.txt" }, cx);
  await settle();
  assert.equal(p.doc.hunks[0].note, "next.txt");
});

test("paired rows align past new lines, preserve inline order and find each edit inside a single hunk", () => {
  const doc = diff.parse(patch), left = diff.split(doc), inline = diff.unified(doc);
  assert.equal(left[2].left, null);
  assert.equal(left[3].left.text, "const label = 'old';");
  assert.equal(left[3].right.text, "const label = 'new';");
  assert.equal(inline[2].pair, left[3].right.text);
  assert.deepEqual(diff.changesIn(left).map(e => [e.start, e.add, e.del]), [[2, 2, 1], [5, 1, 1]]);
  assert.deepEqual(diff.changesIn(inline).map(e => e.hunk), [0, 0]);
  assert.deepEqual(diff.words("const timeoutMs = 30", "const timeoutSec = 30"), [[13, 15]]);
  assert.equal(diff.words("let x = a", "let x = ab"), null);
});

test("ignoring whitespace filters display rows only, preserving patch bytes, anchors and line numbers", () => {
  const doc = diff.parse([
    "diff --git a/a.py b/a.py", "index 1234..abcd 100644", "--- a/a.py", "+++ b/a.py",
    "@@ -1 +1,2 @@", "-\tif x:\r", "+    if x:  \r", "+\t\r",
    "@@ -11,4 +12,5 @@", "-a = 1", "-call(x)", "-b = 2", "+a=3", "+ ", "+  call( x )", "+b=4", " end",
    "@@ -24 +26 @@", "-old", "+new", "",
  ].join("\n"), true, true);
  const before = structuredClone(doc), raw = diff.displayRows(doc);
  const { unified, split, hiddenWhitespace } = diff.displayRows(doc, null, true);
  assert.deepEqual([...hiddenWhitespace], [0, 1]);
  assert.deepEqual(unified.filter(r => r.kind === "hunk").map(r => r.hunk), [1, 2]);
  for (const rows of [unified, split]) {
    assert.deepEqual(diff.changesIn(rows).map(e => [e.hunk, e.del, e.add]), [[1, 1, 1], [1, 1, 1], [2, 1, 1]]);
  }
  assert.deepEqual(unified.find(r => r.old === 12), { kind: " ", old: 12, next: 14, text: "  call( x )" });
  assert.deepEqual(split.find(r => r.left?.n === 12), {
    left: { kind: " ", n: 12, text: "call(x)" }, right: { kind: " ", n: 14, text: "  call( x )" },
  });
  assert.equal(unified.find(r => r.old === 13).pair, "b=4");
  assert.deepEqual(diff.words("  const a = 2 ", "const a=1", true), [[12, 13]]);
  assert.deepEqual(doc, before);
  assert.deepEqual(diff.displayRows(doc), raw);
  assert.equal(diff.hunkPatch(doc, 0), diff.hunkPatch(before, 0));
  assert.match(diff.hunkPatch(doc, 0), /\tif x:\r\n/);
});

test("whitespace-only changes collapse, while whole files preserve both sides and incomplete lines stay visible", () => {
  const doc = diff.parse("@@ -1,3 +1,3 @@\n-  \n-\ta = 1\n-b\t= 2\n+a=1\n+\t\n+ b = 2 \n");
  const filtered = diff.displayRows(doc, null, true);
  assert.deepEqual(filtered.unified, []);
  assert.deepEqual(filtered.split, []);
  const whole = diff.displayRows({ ...doc, whole: true }, null, true);
  assert.deepEqual(diff.changesIn(whole.unified), []);
  assert.deepEqual(diff.changesIn(whole.split), []);
  for (const side of ["left", "right"]) assert.deepEqual(whole.split.flatMap(r => r[side]?.n ?? []), [1, 2, 3]);
  assert.ok(diff.displayRows({ ...doc, cut: true }, null, true).unified.length);
  assert.deepEqual(diff.displayRows(diff.added(" \n\t\n"), null, true).unified, []);
  const long = "x".repeat(diff.LONG);
  for (const prefix of [long, "\ufffd"]) {
    const raw = diff.parse("@@ -1 +1 @@\n-" + prefix + "a\n+" + prefix + (prefix === long ? "b" : " a") + "\n");
    assert.equal(diff.changesIn(diff.displayRows(raw, null, true).split).length, 1);
  }
});

test("large reindents keep isolated inserts and deletions aligned beyond the pairing table limit", () => {
  const old = Array.from({ length: 500 }, (_, i) => "item" + i + "()");
  const next = old.map(line => "    " + line);
  next.splice(350, 1);
  next.splice(100, 0, "    inserted()");
  const doc = diff.parse(["@@ -1,500 +1,500 @@", ...old.map(l => "-" + l), ...next.map(l => "+" + l)].join("\n"));
  const { unified, split } = diff.displayRows(doc, null, true);
  assert.deepEqual(unified.filter(r => r.kind === "+" || r.kind === "-").map(r => r.text), ["    inserted()", "item350()"]);
  assert.deepEqual(diff.changesIn(split).map(e => [e.add, e.del]), [[1, 0], [0, 1]]);
  assert.equal(split.find(r => r.left?.n === 150).right.n, 151);
});

test("split mode follows available width, wraps long lines together and navigates individual edits", () => {
  const calls = [], p = view(src("git-diff/main"), { diff, wrap, review, syntax, settings: () => ({zoom: 1}) });
  const doc = { ...diff.parse(patch), active: 0, expanded: new Map(), baseWidth: 160 };
  Object.assign(p, { doc, mode: "auto", groups: [{files: []}], wrap: true,
    size: {width: 1000}, scroll: { scroll_to_item: (...args) => calls.push(args) } });
  p.buildRows(doc);
  assert.equal(p.diffWidth(), 750);
  assert.equal(p.layout(), "split");
  p.size.width = 576;
  assert.equal(p.layout(), "split");
  assert.equal(p.listShown(), false);
  const plan = p.wrapPlan(doc.split, true, null);
  p.command("next-change");
  assert.equal(doc.active, 1);
  assert.equal(calls.at(-1)[0], plan.starts[2]);
  p.command("next-change");
  assert.equal(doc.active, 0);
  p.command("prev-change");
  assert.equal(doc.active, 1);
  p.size.width = 390;
  assert.equal(p.layout(), "unified");
  doc.oneSided = true;
  p.size.width = 1200;
  assert.equal(p.layout(), "unified");
  assert.deepEqual(diff.revisions({ kind: "work" }, { group: "staged" }), ["HEAD", "Index"]);
  assert.deepEqual(diff.revisions({ kind: "work" }, { group: "unstaged" }), ["Index", "Working Tree"]);
});

test("Source Control opens the selected checkout, reusing one diff and graph pane per tab", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url), "utf8"));
  const find = (root, id) => root.id === id ? root : root.children?.map(n => find(n, id)).find(Boolean);
  const panel = find(layout, "sidebar");
  assert.equal(find(panel, "git").content.mod, "git-diff");
  assert.equal(find(panel, "git-tools"), undefined);
  const requests = [], commands = [], panes = [{ tab: "t", pane: "shell", terminal: "term", cwd: "/repo/src" }];
  const host = {
    panes: () => panes, focused: () => ({ tab: "t", pane: "shell" }), spaces: () => [{ active: true, machine: "remote" }],
    setShared: (name, o) => requests.push([name, o]), run: (name, o) => commands.push([name, o]),
  };
  const toolbar = view(src("git-diff/source-control"), host);
  Object.assign(toolbar, { root: "/repo", on: "remote" });
  toolbar.review("graph");
  assert.equal(requests[0][0], "git-diff.open");
  assert.equal(requests[0][1].source.kind, "graph");
  assert.equal(requests[0][1].root, "/repo");
  assert.equal(requests[0][1].on, "remote");
  assert.equal(requests[0][1].maximize, true);
  assert.equal(commands[0][0], "pane.split");
  panes.push({ tab: "t", pane: "git", mod: "git-diff" });
  toolbar.review("work", "a.txt", "staged");
  assert.equal(requests[1][1].path, "a.txt");
  assert.equal(requests[1][1].group, "staged");
  assert.equal(commands[1][0], "pane.focus");
  assert.equal(requests[1][1].maximize, undefined);
});

test("a graph opened before any diff observes only its own repository's updates", async () => {
  const p = view(src("git-diff/main"), { review }), { cx, settle } = events();
  let reads = 0;
  p.graphOpen = true;
  p.graph = { repo: { root: "/one", on: null }, refresh: () => reads++ };
  const change = { root: "/one", at: 2 };
  p.refreshFromPanel({ ...change, on: "elsewhere" }, cx);
  p.refreshFromPanel(change, cx);
  p.refreshFromPanel(change, cx);
  await settle();
  assert.equal(reads, 1);
  p.refreshFromPanel({ ...change, at: 3 }, cx);
  p.graphOpen = false;
  await settle();
  assert.equal(reads, 1);
  p.req = p.graph.repo;
  p.refreshFromPanel({ ...change, at: 4 }, cx);
  assert.equal(p.stale, true);
});

test("a new Git pane consumes its request once and waits until after paint to zoom", async () => {
  let request = { tab: "active", root: "/repo", source: { kind: "graph" }, at: Date.now(), maximize: true };
  const opened = [], commands = [], { cx, settle } = events();
  const p = view(src("git-diff/main"), {
    review, shared: () => request, setShared: (_, value) => { request = value; },
    panes: () => [{ tab: "active", mod: "git-diff", pane: "git" }],
    run: name => commands.push(name),
  });
  p.tab = "other";
  p.take = o => opened.push(o.source.kind);
  assert.equal(p.requests(cx, true), false);
  p.tab = "active";
  assert.equal(p.requests(cx, true), true);
  p.requests(cx);
  assert.deepEqual(opened, ["graph"]);
  assert.equal(commands.length, 0);
  await settle();
  assert.equal(request, null);
  assert.deepEqual(opened, ["graph"]);
  assert.deepEqual(commands, ["pane.zoom"]);
});

test("a hidden file list keeps its preference across a resize and a history view", () => {
  const prefs = new Map();
  function pane() {
    const p = view(src("git-diff/main"), {
      review, checking: () => true, props: () => ({ tab: "one" }), settings: () => ({ zoom: 2 }),
      ScrollHandle: handles, VirtualListScrollHandle: handles, localStorage: { getItem: key => prefs.get(key) },
    });
    p.init(null, { focus_handle() {} });
    Object.assign(p, { size: { width: 2000 }, groups: [{ files: [{}] }], doc: { widest: 100 } });
    return p;
  }
  const p = pane();
  assert.equal(p.diffWidth(), 750);
  p.command("toggle-list");
  assert.equal(p.diffWidth(), 1000);
  prefs.set("listHidden", p.pending.listHidden);
  const again = pane();
  again.hist = { rows: [{}] };
  assert.equal(again.listShown(), false);
  again.command("toggle-list");
  assert.equal(again.listShown(), true);
  again.size.width = 1200;
  assert.equal(again.diffWidth(), 600);
  again.size.width = 2000;
  assert.equal(again.diffWidth(), 750);
});
