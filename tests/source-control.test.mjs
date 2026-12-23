import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { events, functionsFrom, view } from "./mod-view.mjs";
import { layout as lanes } from "../mods/git-diff/lanes.js";
import * as git from "../mods/git-diff/git.js";
import * as graph from "../mods/git-diff/graph.js";
import * as diff from "../mods/git-diff/diff.js";
import * as commitDiff from "../mods/git-diff/commit-diff.js";
import * as review from "../mods/git-diff/review.js";
import * as workDiff from "../mods/git-diff/work-diff.js";
import * as workflow from "../mods/git-diff/workflow.js";
import { conflicts, resolveBlock, markers } from "../mods/git-diff/conflicts.js";

const src = name => new URL("../mods/git-diff/" + name + ".js", import.meta.url);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });
function run(command, args, { cwd } = {}) {
  const r = spawnSync(command, args, { env, cwd, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) throw r.error;
  return { ...r, code: r.status };
}
const exec = async (...args) => run(...args);
const { sh } = functionsFrom(src("sh"), { exec, window: () => ({ platform: process.platform === "win32" ? "windows" : "linux" }),
  settings: () => ({}) }, ["sh"]);
const checks = functionsFrom(src("git-guard"), { sh }, ["guard", "probe", "PROBE", "parseProbe"]);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "loopy scm "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = dir.replaceAll("\\", "/");
  const cmd = (...args) => {
    const r = run("git", args, { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  const { perform } = functionsFrom(src("ops"), { ...workflow, ...git, ...checks, exec, sh }, ["perform"]);
  const act = (op, options = {}) => perform({ root, on: null, op, ...options });
  const ok = async (op, options) => {
    const result = await act(op, options);
    assert.equal(result.error, undefined, op + " " + result.error);
    return result;
  };
  const put = (path, content) => writeFileSync(join(dir, path), content);
  const status = () => git.parseStatus(cmd(...git.statusArgs));
  const init = async () => {
    await ok("init");
    cmd("symbolic-ref", "HEAD", "refs/heads/main");
    put("file.txt", "original\n");
    await ok("commit", { message: "Initial", all: true });
    return status().oid;
  };
  return { dir, root, cmd, act, ok, init, put, status };
}

const wslWarning = "wsl: 检测到 localhost 代理配置，但未镜像到 WSL。 NAT 模式下的 WSL 不支持 localhost 代理。\r\n";

test("WSL worktree snapshots preserve the staged side, literal paths and HEAD without touching the index",
  { skip: process.platform === "win32" }, async t => {
    const { root, cmd, put, ok } = fixture(t);
    await ok("init");
    const name = "--output=$(touch surprise) '中'\n\t*";
    put(name, "index\n");
    cmd("add", "--", name);
    put(name, "working\n");
    put("untracked\nfile", "new");
    const direct = args => exec("git", [...review.READ, ...args], { cwd: root });
    let calls = 0;
    const batch = (side, path) => {
      calls++;
      return exec("sh", ["-c", workDiff.SCRIPT, "work-diff", side, path], { cwd: root });
    };
    for (const group of ["staged", "unstaged"]) {
      const before = readFileSync(join(root, ".git/index"));
      const plain = await workDiff.read(direct);
      const got = await workDiff.read(() => assert.fail("unexpected Git fallback"), batch, { path: name, group });
      assert.deepEqual(got.groups, plain.groups);
      assert.deepEqual(got.head, plain.head);
      const args = [...review.PATCH, "-U3", ...(group === "staged" ? ["--cached"] : []), "--", name];
      assert.equal(got.preview.stdout, (await direct(args)).stdout);
      const selected = await exec("sh", ["-c", workDiff.SCRIPT, "work-diff", group, name, "patch"], { cwd: root });
      assert.equal(selected.code, 0);
      assert.equal(selected.stdout, got.preview.stdout);
      assert.ok(got.preview.stdout.includes(group === "staged" ? "+index" : "+working"));
      assert.equal(existsSync(join(root, "surprise")), false);
      assert.deepEqual(readFileSync(join(root, ".git/index")), before);
    }
    assert.equal(calls, 2);
    cmd("commit", "-qm", "first");
    cmd("switch", "--detach", "-q");
    assert.deepEqual(await workDiff.read(direct, batch), await workDiff.read(direct));
    const expected = await workDiff.read(direct);
    for (const broken of [() => { throw Error("closed"); }, () => ({ code: 1 }),
      () => ({ code: 0, stdout: "partial\0\0\n" })])
      assert.deepEqual(await workDiff.read(direct, broken), expected);
  });

test("commit hover reads the full message and first-parent counts, reusing selected files", async t => {
  const { init, cmd, put } = fixture(t);
  const calls = [];
  const read = async args => {
    calls.push(args);
    return { code: 0, stdout: cmd(...git.READ, ...args) };
  };
  const root = await init();
  await assert.rejects(git.commitInfo(read, "--output=bad"), /Invalid commit/);
  assert.equal(calls.length, 0);
  const first = await git.commitInfo(read, root);
  assert.deepEqual([first.files, first.add, first.del], [1, 1, 0]);
  const body = "   代码示例\n\n" + "完整内容".repeat(350) + "\n\nReviewed-by: Test";
  cmd("checkout", "-qb", "topic");
  put("file.txt", "new\nline\n");
  cmd("commit", "-qam", "多行说明", "-m", body, "--author=林 <lin@example.invalid>");
  const info = await git.commitInfo(read, cmd("rev-parse", "HEAD").trim(), [{ add: 2, del: 1 }]);
  assert.equal(info.message, "多行说明\n\n" + body);
  assert.equal(info.author, "林");
  assert.equal(info.email, "lin@example.invalid");
  assert.equal(info.committer, "Test");
  assert.match(info.date, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual([info.files, info.add, info.del], [1, 2, 1]);
  assert.ok(calls.at(-1).includes("--no-patch"));
  for (const [source, args] of [[git, git.logArgs(100)], [graph, graph.logArgs(true, 100)]]) {
    assert.ok(!args.includes("--numstat") && !args.includes("--shortstat"));
    const [row] = source.parseLog(cmd(...args));
    assert.equal(row.subject, "多行说明");
    assert.equal(row.info.message, info.message);
    assert.equal(row.info.email, info.email);
    assert.equal(row.info.date, info.date);
    assert.equal(row.info.committer, info.committer);
    const summary = await git.commitInfo(read, row.sha, null, row.info);
    assert.deepEqual(summary, info);
  }
  cmd("checkout", "-q", "main");
  cmd("merge", "--no-ff", "-qm", "Merge topic", "topic");
  const merge = await git.commitInfo(read, cmd("rev-parse", "HEAD").trim());
  assert.deepEqual([merge.files, merge.add, merge.del], [1, 2, 1]);
  assert.equal(calls.length, 5);
  const mergeId = cmd("rev-parse", "HEAD").trim();
  cmd("commit", "-q", "--allow-empty", "-m", "empty");
  const empty = cmd("rev-parse", "HEAD").trim();
  put("binary", "\0\x01\x02");
  put(process.platform === "win32" ? "tab" : "tab\tand\nnewline", "one\ntwo\n");
  cmd("add", ".");
  cmd("commit", "-qm", "files");
  const head = cmd("rev-parse", "HEAD").trim();
  const stats = await git.commitStats(read, [root, mergeId, empty, head]);
  assert.equal(calls.length, 6);
  assert.deepEqual(stats.get(root), { files: 1, add: 1, del: 0 });
  assert.deepEqual(stats.get(mergeId), { files: 1, add: 2, del: 1 });
  assert.deepEqual(stats.get(empty), { files: 0, add: 0, del: 0 });
  assert.deepEqual(stats.get(head), { files: 2, add: 2, del: 0 });
});

test("batched commit statistics reject unsafe arguments and incomplete or reordered results", async () => {
  const a = "a".repeat(64), b = "b".repeat(64);
  let calls = 0;
  for (const ids of [[], [a, "--output=bad"], Array(25).fill(b)])
    await assert.rejects(git.commitStats(() => { calls++; }, ids), /Invalid commit/);
  assert.equal(calls, 0);
  for (const stdout of [a + "\0", b + "\0" + a + "\0", a + "\0" + b + "\0\n3\t2\tpartial", a + "\0broken\0" + b + "\0"])
    await assert.rejects(git.commitStats(async () => ({ code: 0, stdout }), [a, b]), /statistics/);
});

test("an oversized page falls back to the same history walk without bodies", async () => {
  const args = git.logArgs(101, true, 100), calls = [];
  const result = await git.readLog(async input => {
    calls.push(input);
    return { code: 0, stdout: calls.length === 1 ? "truncated" : record(1) };
  }, args);
  assert.equal(git.parseLog(result.stdout)[0].subject, "1");
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes("--skip=100") && !calls[1].some(s => s.includes("%B")));
});

test("the sidebar reads statuses and counts together and prepares the same patches as individual clicks", async t => {
  const { root, cmd, init, put, status, ok } = fixture(t);
  const parent = await init(), calls = [], { cx, settle } = events();
  const read = async args => {
    calls.push(args);
    return { code: 0, stdout: cmd(...git.READ, ...args) };
  };
  const first = await commitDiff.readFiles(read, { kind: "commit", sha: parent });
  assert.deepEqual(first, [{ mark: "A", path: "file.txt", add: 1, del: 0, binary: false }]);
  put("file.txt", "new\r\nlines\r\n");
  put("new file.ts", "const value = 1;\n");
  put("中文.md", "diff --git a/file.txt b/file.txt\n");
  await ok("commit", { message: "Another", all: true });
  const sha = status().oid, wsl = "Ubuntu", source = { kind: "commit", sha, parent };
  const panel = panelHost({}, (_, args) => read(args.slice(git.READ.length)));
  Object.assign(panel, { root, wsl, view: "graph", commits: [{ sha, parents: [parent] }], index: new Map([[sha, 0]]) });
  calls.length = 0;
  panel.pick({ kind: "commit", sha });
  for (const task of panel.tasks.splice(0)) cx.spawn(task);
  await settle();
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("--raw") && calls[0].includes("--numstat"));
  const req = { root, source }, entry = commitDiff.lookup(req, wsl);
  assert.equal(panel.details.get(sha).files, entry.files);
  assert.deepEqual(entry.files.map(f => [f.mark, f.add, f.del]), [["M", 2, 1], ["A", 1, 0], ["A", 1, 0]]);
  for (const { path } of entry.files) {
    assert.equal(entry.patches.get(path), cmd(...git.READ, "--literal-pathspecs", "-c", "core.quotePath=false",
      ...review.PATCH, "-U3", parent, sha, "--", path));
  }
  assert.equal(commitDiff.lookup(req, "another distro"), undefined);
  for (const change of [{ root: "/other" }, { on: "remote" }, { source: { ...source, parent: null } }, { source: { kind: "work" } }])
    assert.equal(commitDiff.lookup({ ...req, ...change }, wsl), undefined);
  put("binary", "hello\0world");
  cmd("rm", "-q", "file.txt");
  await ok("commit", { message: "Binary and deletion", all: true });
  const next = { kind: "commit", parent: sha, sha: status().oid };
  const files = await commitDiff.readFiles(read, next);
  assert.deepEqual(files.map(f => [f.mark, f.binary]), [["A", true], ["D", false]]);
  commitDiff.remember({ root, source: next }, wsl, files, read, cx);
  commitDiff.remember(req, "another distro", [{ add: 1001, del: 0 }], read, cx);
  await settle();
  assert.equal(calls.length, 3, "no background patch for large or binary commits");
});

test("WSL startup messages don't hide an ordinary folder or a real Git error", async t => {
  const { root, ok } = fixture(t);
  const { probe } = functionsFrom(src("git-guard"), { sh: async (...args) => {
    const r = await sh(...args);
    return { ...r, stderr: wslWarning + r.stderr };
  } }, ["probe"]);
  assert.equal(await probe(root), null);
  await ok("init");
  assert.equal((await probe(root)).root, root);

  const denied = functionsFrom(src("git-guard"), { sh: async () => ({
    code: 3, stderr: wslWarning + "fatal: cannot change to '/private': Permission denied\n",
  }) }, ["probe"]);
  await assert.rejects(denied.probe("/private"), { message: "fatal: cannot change to '/private': Permission denied" });
});

test("one panel query discovers nested repositories or reads a complete checkout, including linked worktrees", async t => {
  const { root, cmd, init, put } = fixture(t);
  let calls = 0;
  const { inspect, statuses } = functionsFrom(src("ops"), { ...git, ...checks, home: () => "/unused",
    sh: (...args) => { calls++; return sh(...args); } }, ["inspect", "statuses"]);
  cmd("init", "-q", "two words");
  cmd("init", "-q", "apps/one");
  cmd("init", "-q", "node_modules/ignore");
  const folder = await inspect(root, null, 6);
  assert.equal(calls, 1);
  assert.equal(folder.at, null);
  assert.deepEqual([...folder.inside], [root + "/apps/one", root + "/two words"]);
  assert.deepEqual([...(await inspect(root, null, 2)).inside], [root + "/two words"]);
  assert.equal((await inspect(root, null, 0)).inside.length, 0);
  put(".gitignore", "apps/\ntwo words/\nnode_modules/\nother tree/\n");
  await init();
  cmd("worktree", "add", "-q", "-b", "linked", "other tree");
  cmd("remote", "add", "origin", root + "/two words");
  put("file.txt", "stashed\n");
  cmd("stash", "push", "-q", "-m", "A local stash");
  put("file.txt", "edited\n");
  put("quoted ' file 中文.txt", "new\n");
  if (process.platform !== "win32") put("a\nb.txt", "new\n");
  calls = 0;
  const snap = await inspect(root + "/apps", null, 6);
  assert.equal(calls, 1);
  assert.equal(snap.at.root, root);
  assert.equal(snap.status, cmd(...git.statusArgs));
  assert.equal(snap.refs, cmd(...git.refArgs));
  assert.equal(snap.stashes, cmd(...git.stashArgs));
  assert.equal(snap.remotes, cmd("remote"));
  assert.equal(snap.trees, cmd("-c", "core.quotepath=false", "worktree", "list", "--porcelain"));
  const linked = await inspect(root + "/other tree", null, 0);
  assert.equal(linked.at.common, root + "/.git");
  assert.equal(git.parseStatus(linked.status).branch, "linked");
  const preview = await inspect(root, null, 2, "preview");
  assert.equal(preview.status, snap.status);
  assert.equal(preview.refs, undefined);
  calls = 0;
  const reports = await statuses([root, root + "/gone", root + "/other tree"], null);
  assert.equal(calls, 1);
  assert.deepEqual([...reports.keys()], [root, root + "/other tree"]);
  assert.deepEqual(reports.get(root), git.parseStatus(snap.status));
  assert.equal(reports.get(root + "/other tree").branch, "linked");
});

test("Source Control offers confirmed setup only after checking for nested repositories", async () => {
  const calls = [], clicks = new Map(), labels = [];
  function element() {
    let id;
    const el = new Proxy({}, { get: (_, method) => (...args) => {
      if (method === "id") id = args[0];
      if (method === "child" && typeof args[0] === "string") labels.push(args[0]);
      if (method === "on_click") clicks.set(id, args[0]);
      if (method === "when" && args[0]) args[1](el);
      return el;
    } });
    return el;
  }
  const nested = [];
  const panel = view(src("source-control"), {
    git, ops: { inspect: async () => ({ at: null, inside: nested }), below: async () => [] },
    div: element, h_flex: element, v_flex: element, svg: element,
    confirm: (_title, _detail, _button, request) => calls.push(request),
    promptFor: request => calls.push(request),
  });
  const cwd = "/work/new folder", on = "remote";
  Object.assign(panel, { pin: { cwd, on }, choice: {}, bad: new Set(), pending: {}, surveys: new Map() });
  panel.reset();
  panel.context = panel.key();
  panel.welcome({});
  assert.equal(clicks.size, 0);
  await panel.read(cwd, on, panel.context);
  assert.equal(panel.error, null);
  panel.welcome({});
  assert.ok(labels.includes("Initialize Repository"));
  assert.ok(labels.includes("Clone Repository…"));
  assert.equal(calls.length, 0);
  const click = id => clicks.get(id)({}, { stop_propagation() {} });
  click("init-repo");
  click("clone-repo");
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ root: cwd, on, op: "init" }, { root: cwd, on, op: "clone" }]);
  panel.busy = "clone";
  await panel.read(cwd, on, panel.context);
  click("init-repo");
  assert.equal(calls.length, 2);

  panel.busy = null;
  nested.push(cwd + "/app", cwd + "/other");
  const { cx, settle } = events();
  await panel.read(cwd, on, panel.context, cx);
  await settle();
  assert.equal(panel.choice[panel.folder()], nested[0]);
  click("init-repo");
  assert.equal(calls.length, 2);
  clicks.clear();
  panel.welcome({});
  assert.equal(clicks.size, 0);
  panel.head({});
  assert.ok(clicks.has("git-chip-0") && clicks.has("git-chip-1"));
  assert.ok(labels.includes("other"));
  assert.equal(clicks.has("git-fetch"), false);
});

test("repository switches reuse discovery, show changes before history, and ignore late replies", async () => {
  const { cx, settle } = events();
  const cwd = "/work", a = cwd + "/a", b = cwd + "/b", calls = [], logs = [];
  const ops = { below: async () => [], inspect: async dir => {
    calls.push(dir);
    if (dir === cwd) return { at: null, inside: [a, b] };
    return { at: { root: dir }, status: "# branch.head main\0? local.txt\0", refs: "", stashes: "", remotes: "", trees: "" };
  } };
  const panel = view(src("source-control"), { ...workflow, git, ops, lanes, exec: async (_, args) => {
    assert.equal(args[git.READ.length], "log");
    return new Promise(resolve => logs.push(resolve));
  } });
  Object.assign(panel, { pin: { cwd, on: null }, choice: {}, pending: {}, surveys: new Map(), bad: new Set(),
    view: "work", watch() {}, showDraft() {}, find: { value: () => "" } });
  panel.reset();
  panel.refresh(cx);
  await settle();
  assert.equal(panel.choice[panel.folder()], a);
  const rendered = [];
  cx.notify = () => { if (panel.root) rendered.push([panel.root, panel.sel?.kind, panel.status.unstaged[0]?.path]); };
  for (const dir of [a, b, a]) {
    panel.view = "graph";
    panel.choose(dir);
    panel.refresh(cx);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(calls, [cwd, a, b, a]);
  assert.deepEqual(rendered, [a, b, a].map(dir => [dir, "work", "local.txt"]));
  assert.equal(logs.length, 3);
  for (const i of [2, 1, 0]) logs[i]({ code: 0, stdout: ["a".repeat(40), "", "1", "author", String(i)].join("\x1f") + "\0" });
  await settle();
  assert.equal(panel.root, a);
  assert.equal(panel.commits.at(-1).subject, "2");
  assert.equal(panel.error, null);
});

test("a remounted panel can show recent sibling names but always rechecks them before polling", async () => {
  const { cx, settle } = events();
  const cwd = "/home", pin = { cwd, on: null }, key = JSON.stringify(pin);
  const calls = [];
  const panel = view(src("source-control"), { git, ops: { below: async () => [], inspect: async (...args) => {
    calls.push(args);
    return { at: null, inside: ["/home/b", "/home/c"] };
  } } });
  Object.assign(panel, { pin, wsl: "Ubuntu", choice: { [key]: "/home/b" }, pending: {}, surveys: new Map() });
  panel.reset();
  panel.saveSurvey(key, null, cwd, null, [], ["/home/a", "/home/b"]);
  const saved = panel.pending.repositoryStrip;
  const data = JSON.parse(saved);
  assert.deepEqual(data.names, ["a", "b"]);
  panel.surveys.clear();
  for (const patch of [{ at: 0 }, { wsl: "other" }, { names: ["../outside", "b"] }]) {
    panel.restoreStrip(JSON.stringify({ ...data, ...patch }));
    assert.equal(panel.surveys.size, 0);
  }
  panel.restoreStrip(saved);
  assert.equal(panel.surveys.get(key).repos[0].root, "/home/a");
  assert.equal(panel.root, null);
  panel.survey(cwd, null, key, cx);
  await settle();
  assert.deepEqual(calls, [[cwd, null, 2, false]]);
  assert.deepEqual(Array.from(panel.surveys.get(key).repos, r => r.root), ["/home/b", "/home/c"]);
  panel.saveSurvey(key, null, cwd, null, [], ["/home/b"]);
  assert.equal(panel.pending.repositoryStrip, "");
});

const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const record = n => [n.toString(16).padStart(40, "0"), "", "1", "author", String(n)].join("\x1f") + "\0";
const snapshot = (root, branch = "main") => ({
  at: { root }, status: "# branch.head " + branch + "\0# branch.oid " + "a".repeat(40) + "\0? local.txt\0",
  refs: "", stashes: "", remotes: "", trees: "",
});
function panelHost(ops, exec) {
  const panel = view(src("source-control"), { ...workflow, git, commitDiff, ops, lanes, exec });
  Object.assign(panel, { pin: { cwd: "/work", on: null }, choice: {}, pending: {}, surveys: new Map(),
    tasks: [], bad: new Set(), view: "work", watch() {}, showDraft() {}, find: { value: () => "" } });
  panel.reset();
  panel.saveSurvey(panel.folder(), null, "/work", null, [], ["/work/a", "/work/b", "/work/c"]);
  panel.choose("/work/a");
  return panel;
}

test("Changes skips history, Refs reads merge badges and Graph displays before slow diff stats", async () => {
  const { cx, settle } = events(), calls = [];
  let finishDiff;
  const panel = panelHost({ inspect: async dir => {
    const data = snapshot(dir);
    data.status += "1 .M N... 100644 100644 100644 abc def file.txt\0";
    return data;
  } }, async (_, args) => {
    const cmd = args[git.READ.length];
    calls.push(cmd);
    if (cmd === "diff") return new Promise(resolve => { finishDiff = resolve; });
    return { code: 0, stdout: cmd === "log" ? record(9) : "" };
  });
  panel.refresh(cx);
  await nextTurn();
  assert.deepEqual(calls, ["diff"]);
  panel.setView("graph", cx);
  await nextTurn();
  assert.equal(panel.commits.at(-1).subject, "9");
  assert.deepEqual(calls, ["diff", "log"]);
  panel.setView("refs", cx);
  await nextTurn();
  panel.setView("work", cx);
  panel.setView("graph", cx);
  finishDiff({ code: 0, stdout: "2\t4\tfile.txt\0" });
  await settle();
  assert.deepEqual(calls, ["diff", "log", "for-each-ref"]);
  assert.equal(panel.stats.unstaged["file.txt"].del, 4);
});

test("SCM pagination skips the working row, reuses a bounded preview, and validates the branch on return", async () => {
  const { cx, settle } = events(), calls = [];
  let branch = "main", checks = 0;
  const panel = panelHost({ inspect: async dir => { checks++; return snapshot(dir, branch); } }, async (_, args) => {
    calls.push(args);
    const offset = Number(args.find(a => a.startsWith("--skip="))?.slice(7) ?? 0);
    return { code: 0, stdout: Array.from({ length: offset ? 16 : 101 }, (_, i) => record(i + offset)).join("") };
  });
  panel.view = "graph";
  panel.refresh(cx);
  await settle();
  assert.equal(panel.commits.length, 101);
  panel.loadMore(cx);
  panel.loadMore(cx);
  await settle();
  assert.equal(checks, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes("--skip=100") && calls[1].includes("-n101"));
  assert.equal(panel.commits.length, 117);
  assert.equal(panel.more, false);
  panel.choose("/work/b");
  panel.refresh(cx);
  await settle();
  panel.choose("/work/a");
  panel.refresh(cx);
  assert.equal(panel.root, null);
  assert.equal(panel.preview.branch, "main");
  assert.equal(panel.preview.files[0].path, "local.txt");
  assert.equal(panel.preview.page.items.length, 100);
  await settle();
  assert.equal(panel.root, "/work/a");
  assert.equal(calls.length, 3);
  branch = "feature";
  panel.refresh(cx);
  await settle();
  assert.equal(calls.length, 4);
  assert.equal(panel.status.branch, "feature");
  panel.pin.on = "remote";
  panel.choose("/work/a");
  panel.saveSurvey(panel.folder(), "remote", "/work", null, [], ["/work/a"]);
  panel.refresh(cx);
  assert.equal(panel.preview, undefined);
  await settle();
});

test("the direct list arrives before a deep search and one batch omits the active repository", async () => {
  const { cx, settle } = events(), calls = [];
  let finishScan;
  const panel = panelHost({
    inspect: async dir => dir === "/work" ? { inside: ["/work/a", "/work/b"], at: null } : snapshot(dir),
    below: async () => new Promise(resolve => { finishScan = resolve; }),
    statuses: async roots => {
      calls.push([...roots]);
      return new Map(roots.map(root => [root, git.parseStatus(snapshot(root).status)]));
    },
  });
  panel.choice = {};
  panel.refresh(cx);
  await nextTurn();
  assert.equal(panel.choice[panel.folder()], "/work/a");
  panel.choose("/work/b");
  panel.refresh(cx);
  await nextTurn();
  assert.equal(panel.root, "/work/b");
  finishScan(["/work/a", "/work/b", "/work/deeper/c"]);
  await settle();
  panel.peek(Date.now(), cx);
  panel.peek(Date.now(), cx);
  await settle();
  assert.deepEqual(calls, [["/work/a", "/work/deeper/c"]]);
  assert.equal(panel.root, "/work/b");
  assert.equal(panel.surveys.get(panel.folder()).states["/work/deeper/c"].changes, 1);
});

test("the full graph can compare two commits when the sidebar hasn't loaded any history", async () => {
  const panel = panelHost({ inspect: async root => snapshot(root) }, () => assert.fail("unexpected history read"));
  const { cx, settle } = events();
  panel.refresh(cx);
  await settle();
  let menu, diff;
  panel.menu = data => { menu = data; };
  panel.pane = (name, data) => { diff = data.source; };
  const commit = { root: panel.root, sha: "b".repeat(40), selected: "a".repeat(40), selectedOlder: true };
  panel.command({ name: "commit-menu", commit }, cx);
  await panel.act({ op: "compare", root: panel.root, sha: menu.sha, with: menu.selected, selectedOlder: menu.selectedOlder }, cx);
  assert.equal(diff.from, commit.selected);
  assert.equal(diff.to, commit.sha);
  assert.equal(panel.commits.length, 0);
});

test("the tab strip preloads one stable local project only while Git is hidden", async () => {
  const { cx, settle } = events(), calls = [], timers = [], tabs = {};
  cx.timer.after = (_ms, fn) => {
    const timer = { fn, cancel() { this.cancelled = true; } };
    timers.push(timer);
    return timer;
  };
  const tree = { hidden: true, content: { mod: "git-diff", props: { scm: true } } };
  const space = { active: true, folder: "/first", machine: null };
  const { warmProject, recent, previewKey } = functionsFrom(src("source-control"), {
    git, spaces: () => [space], panes: () => [], focused: () => null, app: () => ({ active: true }),
    layout: () => tree, settings: () => ({ wsl: "Ubuntu" }), ops: {
      inspect: async (...args) => { calls.push(args); return snapshot(args[0]); },
    },
  }, ["warmProject", "recent", "previewKey"]);
  const warm = () => warmProject(tabs, cx, tree, { active: true });
  warm();
  space.folder = "/last";
  warm(); warm();
  assert.equal(timers.length, 2);
  assert.ok(timers[0].cancelled);
  timers[1].fn(cx);
  await settle();
  assert.deepEqual(calls, [["/last", null, 2, "preview"]]);
  assert.equal(recent(previewKey("Ubuntu", null, "/last")).branch, "main");
  assert.equal(recent(previewKey("Other", null, "/last")), undefined);
  space.machine = "remote";
  warm();
  space.machine = null;
  tree.hidden = false;
  warm();
  assert.equal(timers.length, 2);
});

test("SCM parses real staged, unstaged and new paths, keeps literal wildcard paths independent", async t => {
  const { init, cmd, put, status, ok, act } = fixture(t);
  const head = await init();
  put("file.txt", "second\n");
  put("file[1].txt", "new\n");
  put("file1.txt", "other\n");
  await ok("stage", { paths: ["file[1].txt"] });
  put("file[1].txt", "third\n");
  const lists = workflow.groups(status());
  assert.deepEqual(lists.map(g => g.id), ["staged", "unstaged", "untracked"]);
  assert.deepEqual(lists[0].files, [{ mark: "A", path: "file[1].txt" }]);
  assert.equal(lists[2].files.length, 1);
  await ok("unstage", { paths: ["file[1].txt"] });
  assert.equal(status().staged.length, 0);
  await ok("stage", { paths: ["file.txt"] });
  await ok("commit", { message: "One file", expect: { branch: "main", refs: [["HEAD", head]] } });
  assert.equal(status().unstaged.length, 2);
  assert.ok((await act("stage", { paths: [], expect: {} })).error);
  assert.ok((await act("stage", { paths: ["../other"] })).error);
  assert.ok((await act("stage", { expect: { branch: "main", refs: [["HEAD", head]] } })).error);
  await ok("amend", { message: "Changed" });
  assert.equal(cmd("log", "-1", "--format=%s").trim(), "Changed");
  await ok("undo");
  assert.equal(status().oid, head);
  assert.equal(status().staged.length, 1);
  await ok("stash", { message: "Draft" });
  assert.equal(status().unstaged.length, 0);
  await ok("stash-pop", { ref: "stash@{0}" });
  assert.equal(status().unstaged.length, 3);
});

test("branch, tag, worktree and remote operations use explicit targets and never force a push", async t => {
  const { root, cmd, init, put, status, ok } = fixture(t);
  const head = await init();
  await ok("branch", { name: "feature", at: head, go: true });
  await ok("branch-rename", { branch: "feature", name: "topic" });
  assert.equal(status().branch, "topic");
  put("test.txt", "content");
  await ok("commit", { message: "Topic", all: true });
  const sha = status().oid;
  await ok("switch", { branch: "main" });
  await ok("merge", { sha });
  assert.equal(status().oid, sha);
  await ok("tag", { name: "v1", at: sha });
  assert.equal(cmd("rev-parse", "v1").trim(), sha);
  await ok("worktree-add", { name: "another", folder: root + "/linked" });
  const trees = workflow.worktrees(cmd("worktree", "list", "--porcelain"));
  assert.equal(trees[1].branch, "another");
  const { removal } = await ok("worktree-check", { folder: trees[1].path });
  assert.deepEqual(removal.ignored, []);
  await ok("worktree-remove", { folder: trees[1].path, removal });
  assert.equal(existsSync(trees[1].path), false);
  cmd("init", "--bare", "-b", "main", "remote.git");
  await ok("remote-add", { name: "test", url: root + "/remote.git" });
  await ok("remote-rename", { remote: "test", name: "origin" });
  await ok("push", { remote: "origin", branch: "main", track: true });
  await ok("sync", { remote: "origin", branch: "main", remoteBranch: "main", sha });
  await ok("clone", { url: root + "/remote.git", folder: "copy" });
  assert.equal(cmd("-C", "copy", "rev-parse", "HEAD").trim(), sha);
  await ok("remote-remove", { remote: "origin" });
  assert.equal(cmd("remote"), "");
});

test("branch and integration actions leave a colliding ignored file, HEAD and index alone", async t => {
  const { root, cmd, init, put, status, act } = fixture(t);
  put(".gitignore", ".env\nremote.git/\n");
  const base = await init();
  cmd("switch", "-q", "-c", "other");
  put(".env", "incoming");
  cmd("add", "-f", ".env");
  cmd("commit", "-qm", "Track the file");
  const sha = status().oid;
  cmd("rm", "-q", ".env");
  cmd("commit", "-qm", "Delete the file");
  const deleted = status().oid;
  cmd("switch", "-q", "main");
  cmd("branch", "topic", sha);
  cmd("init", "--bare", "-b", "main", "remote.git");
  cmd("remote", "add", "origin", root + "/remote.git");
  cmd("push", "-q", "origin", "topic:main", "topic:feature");
  cmd("branch", "--set-upstream-to=origin/main", "main");
  put(".env", "keep this");
  const check = async (op, options, head = base) => {
    const result = await act(op, options);
    assert.match(result.error ?? "", /\.env/, op + ": " + result.error);
    assert.equal(readFileSync(root + "/.env", "utf8"), "keep this");
    assert.equal(status().oid, head);
    assert.equal(status().branch, "main");
    assert.equal(cmd("status", "--porcelain"), "");
    assert.equal(cmd("stash", "list"), "");
  };
  await check("switch", { branch: "topic" });
  await check("track", { name: "origin/feature" });
  await check("branch", { name: "new", go: true, at: sha });
  await check("detach", { sha });
  await check("cherry-pick", { sha });
  await check("revert", { sha: deleted });
  await check("pull");
  await check("sync", { branch: "main", remote: "origin", remoteBranch: "main", sha: base });
  cmd("commit", "--allow-empty", "-qm", "Diverge");
  const local = status().oid;
  await check("merge", { sha }, local);
  await check("rebase", { sha }, local);
  await check("pull-rebase", {}, local);
});

for (const op of ["cherry-pick", "revert", "rebase", "pull-rebase"]) {
  test(op + " protects an ignored file from a modify/delete conflict", async t => {
    const { root, cmd, init, put, status, act } = fixture(t);
    put(".gitignore", ".env\nremote.git/\n");
    await init();
    put(".env", "base");
    cmd("add", "-f", ".env");
    cmd("commit", "-qm", "Track settings");
    const replay = op === "rebase" || op === "pull-rebase";
    cmd("switch", "-qc", "topic");
    if (replay) cmd("rm", "-q", ".env");
    else put(".env", "incoming");
    cmd("commit", "-qam", "Change settings");
    const sha = status().oid;
    cmd("switch", "-q", "main");
    if (replay) {
      // Neither tip contains .env, but the first replayed patch writes it.
      put(".env", "intermediate");
      cmd("commit", "-qam", "Update settings");
    }
    cmd("rm", "-q", ".env");
    cmd("commit", "-qm", "Stop tracking settings");
    if (op === "pull-rebase") {
      cmd("init", "--bare", "-b", "main", "remote.git");
      cmd("remote", "add", "origin", root + "/remote.git");
      cmd("push", "-q", "origin", "topic:main");
      cmd("branch", "--set-upstream-to=origin/main", "main");
    }
    put(".env", "private");
    const result = await act(op, op === "pull-rebase" ? {} : { sha });
    assert.equal(readFileSync(root + "/.env", "utf8"), "private");
    assert.match(result.error ?? "", /\.env/);
    assert.equal(cmd("status", "--porcelain"), "");
  });
}

for (const op of ["merge", "cherry-pick", "rebase"]) {
  test(op + " protects ignored files at a renamed directory's destination", async t => {
    const { root, cmd, init, put, status, act } = fixture(t);
    put(".gitignore", ".env\n");
    mkdirSync(root + "/src");
    put("src/file", "tracked");
    await init();
    const add = () => { put("src/.env", "incoming"); cmd("add", "-f", "src/.env"); };
    const rename = () => cmd("mv", "src", "lib");
    cmd("switch", "-qc", "topic");
    if (op === "rebase") rename(); else add();
    cmd("commit", "-qm", "Topic change");
    const sha = status().oid;
    cmd("switch", "-q", "main");
    if (op === "rebase") add(); else rename();
    cmd("commit", "-qm", "Local change");
    mkdirSync(root + "/lib", { recursive: true });
    put("lib/.env", "private");
    const result = await act(op, { sha });
    assert.equal(readFileSync(root + "/lib/.env", "utf8"), "private");
    assert.match(result.error ?? "", /\.env/);
    assert.equal(cmd("status", "--porcelain"), "");
  });
}

test("a clean merge follows a renamed file and leaves ignored siblings alone", async t => {
  const { root, cmd, init, put, status, ok } = fixture(t);
  put(".gitignore", ".env\n");
  mkdirSync(root + "/src");
  put("src/file", "base");
  await init();
  cmd("switch", "-qc", "topic");
  put("src/file", "incoming");
  cmd("commit", "-qam", "Update file");
  const sha = status().oid;
  cmd("switch", "-q", "main");
  cmd("mv", "src", "lib");
  cmd("commit", "-qm", "Move directory");
  put("lib/.env", "private");
  await ok("merge", { sha });
  assert.equal(readFileSync(root + "/lib/file", "utf8"), "incoming");
  assert.equal(readFileSync(root + "/lib/.env", "utf8"), "private");
});

test("pull allows ignored siblings but stops on overlapping nested paths", async t => {
  const { root, cmd, init, put, status, act, ok } = fixture(t);
  put(".gitignore", "cache/\nremote.git/\n");
  await init();
  cmd("switch", "-q", "-c", "topic");
  mkdirSync(root + "/cache");
  put("cache/public", "ok");
  cmd("add", "-f", "cache/public");
  cmd("commit", "-qm", "Sibling");
  const sibling = status().oid;
  put("cache/private", "unsafe");
  cmd("add", "-f", "cache/private");
  cmd("commit", "-qm", "Collision");
  const sha = status().oid;
  cmd("switch", "-q", "main");
  mkdirSync(root + "/cache", { recursive: true });
  put("cache/private", "local");
  assert.match((await act("merge", { sha })).error, /cache\/private/);
  cmd("init", "--bare", "-b", "main", "remote.git");
  cmd("remote", "add", "origin", root + "/remote.git");
  cmd("push", "-q", "origin", sibling + ":refs/heads/main");
  cmd("branch", "--set-upstream-to=origin/main", "main");
  await ok("pull");
  assert.equal(status().oid, sibling);
  await ok("pull-rebase");
  assert.equal(readFileSync(root + "/cache/private", "utf8"), "local");
});

test("worktree removal lists ignored paths, can be cancelled, and requires explicit approval", async t => {
  const { root, cmd, init, put, act } = fixture(t);
  put(".gitignore", ".env\nbuild/\n");
  const head = await init();
  cmd("worktree", "add", "-q", "-b", "linked", "other tree");
  const folder = root + "/other tree";
  mkdirSync(folder + "/build");
  put("other tree/.env", "local settings");
  put("other tree/build/产物", "artifact");
  assert.equal(cmd("-C", folder, "status", "--porcelain"), "");

  const requests = [], overlays = [];
  const ops = { request: r => requests.push(r), perform: r => act(r.op, r) };
  const { rows } = functionsFrom(src("menu"), { ops }, ["rows"]);
  const trees = workflow.worktrees(cmd("worktree", "list", "--porcelain"));
  rows({ root, on: null, kind: "worktrees", head, branch: "main", trees })
    .find(r => r.label?.startsWith("Remove linked")).act();
  const check = requests.pop();
  assert.equal(check.op, "worktree-check");
  const panel = view(src("source-control"), { ops, openOverlay: o => overlays.push(o) });
  Object.assign(panel, { root, on: null, key: () => root, context: root, drafts: new Map(), draftKey: JSON.stringify([null, root]) });
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), stop_propagation() {} };
  const labels = [];
  let keyDown, toggle, closed = 0;
  function element() {
    const el = new Proxy({}, { get: (_, m) => (v, fn) => {
      if (m === "child" && typeof v === "string") labels.push(v);
      if (m === "when" && v) fn(el);
      if (m === "on_key_down") keyDown = v;
      if (m === "on_change") toggle = v;
      return el;
    } });
    return el;
  }
  async function open() {
    await panel.act(check, cx);
    const { props } = overlays.pop();
    const dialog = view(src("confirm"), {
      ops, props: () => props, closeOverlay: () => closed++, theme: () => ({}), Checkbox: { new: element }, Scrollbar: { vertical: element },
      div: element, h_flex: element, v_flex: element, svg: element,
      v_virtual_list: (_, end, _size, _key, draw) => { draw({ start: 0, end }); return element(); },
    });
    dialog.init(cx);
    dialog.render();
  }
  await open();
  assert.ok(labels.includes(folder) && labels.includes(".env") && labels.includes("build/"));
  keyDown({ key: "enter" }, cx);
  assert.equal(closed, 0);
  keyDown({ key: "escape" }, cx);
  assert.equal(closed, 1);
  assert.equal(requests.length, 0);
  assert.equal(readFileSync(folder + "/.env", "utf8"), "local settings");
  await open();
  toggle(true, cx);
  keyDown({ key: "enter" }, cx);
  const confirmed = requests.pop();
  assert.equal(confirmed.op, "worktree-remove");
  assert.equal((await ops.perform(confirmed)).note, "Worktree removed");
  assert.equal(existsSync(folder), false);
  assert.equal(cmd("rev-parse", "linked").trim(), head);
});

test("a stale, missing or mismatched worktree approval never deletes files", async t => {
  const { root, cmd, init, put, ok, act } = fixture(t);
  put(".gitignore", ".env\n*.config\n");
  await init();
  const folder = root + "/linked";
  cmd("worktree", "add", "-q", "-b", "linked", "linked");
  const preview = async () => (await ok("worktree-check", { folder })).removal;
  const remove = async removal => assert.ok((await act("worktree-remove", { folder, removal })).error);
  await remove();
  const clean = await preview();
  put("linked/.env", "local");
  await remove(clean);
  const previous = await preview();
  await remove({ ...previous, folder: root });
  put("linked/配置 with spaces.config", "new");
  await remove(previous);
  const updated = await preview();
  assert.ok(updated.ignored.includes("配置 with spaces.config"));
  cmd("-C", folder, "switch", "-q", "-c", "renamed");
  await remove(updated);
  const fresh = await preview();
  cmd("worktree", "lock", folder);
  await remove(fresh);
  cmd("worktree", "unlock", folder);
  put("linked/file.txt", "in use");
  await remove(fresh);
  assert.equal(readFileSync(folder + "/.env", "utf8"), "local");
});

test("failed, partial and unreadable ignored-file scans prevent worktree removal", async () => {
  const root = "/repo", folder = "/other", head = "a".repeat(40);
  const list = `worktree ${root}\nHEAD ${head}\nbranch refs/heads/main\n\nworktree ${folder}\nHEAD ${head}\nbranch refs/heads/linked\n\n`;
  const clean = `# branch.oid ${head}\0# branch.head linked\0`;
  const removal = { folder, branch: "linked", head, ignored: [] };
  const methods = status => ({
    git: async args => args.includes("status") ? { code: 0, stdout: clean, stderr: wslWarning, ...status }
      : { code: 0, stdout: list, stderr: wslWarning },
    write: () => assert.fail("must not remove the worktree"),
  });
  assert.deepEqual((await workflow.extraAction({ op: "worktree-check", root, folder }, methods())).removal, removal);
  for (const status of [{ code: 1 }, { stderr: wslWarning + "warning: permission denied" }, { stdout: clean + "! .env" }, { stdout: "" }]) {
    const result = await workflow.extraAction({ op: "worktree-remove", root, folder, removal }, methods(status));
    assert.match(result.error, /verify/);
  }
});

test("merge conflicts block bulk stage and commit, allow explicit resolution and continuation", async t => {
  const { init, cmd, put, status, ok, act } = fixture(t);
  const head = await init();
  await ok("branch", { name: "other", at: head, go: true });
  put("file.txt", "incoming\n");
  await ok("commit", { message: "Their side", all: true });
  const sha = status().oid;
  await ok("switch", { branch: "main" });
  put("file.txt", "current\n");
  await ok("commit", { message: "My side", all: true });
  assert.ok((await act("merge", { sha })).error);
  assert.equal(workflow.groups(status())[0].id, "merge");
  assert.ok((await act("stage")).error);
  assert.ok((await act("unstage")).error);
  assert.ok((await act("resolved", { path: "file.txt" })).error);
  assert.ok((await act("commit", { message: "No" })).error);
  const text = cmd("show", ":2:file.txt") + cmd("show", ":3:file.txt");
  put("file.txt", text);
  await ok("resolved", { path: "file.txt" });
  await ok("unstage");
  assert.equal(status().staged.length, 0);
  await ok("stage", { paths: ["file.txt"] });
  await ok("continue", { operation: "Merge" });
  assert.equal(cmd("show", "HEAD:file.txt"), "current\nincoming\n");
  assert.equal(status().unstaged.length, 0);
});

test("Add to .gitignore protects literal filenames and leaves tracked files alone", async t => {
  const { init, put, cmd, act, ok } = fixture(t);
  await init();
  put(".gitignore", "/existing");
  put("new [1].txt", "ignore");
  put("new 1.txt", "keep");
  await ok("ignore", { path: "new [1].txt" });
  assert.ok((await act("ignore", { path: "file.txt" })).error);
  assert.equal(cmd("ls-files", "--others", "--exclude-standard", "-z"), ".gitignore\0new 1.txt\0");
  assert.equal(cmd("check-ignore", "existing").trim(), "existing");
});

test("multi-selection uses visible order and never combines index and working tree entries", () => {
  const files = ["a/b", "b", "a/d", "c/d"].map(path => ({ path }));
  const rows = [...workflow.byFolder(files).values()].flat();
  assert.deepEqual(rows.map(f => f.path), ["b", "a/b", "a/d", "c/d"]);
  const select = (prev, path, mods, id = "unstaged") => workflow.selectFiles(prev, id, rows, path, mods);
  const a = select(null, "a/b"), b = select(a, "c/d", { shift: true });
  assert.deepEqual([...b.paths], ["a/b", "a/d", "c/d"]);
  const c = select(b, "a/d", { control: true });
  assert.deepEqual([...c.paths], ["a/b", "c/d"]);
  assert.deepEqual([...select(c, "b", { control: true }, "staged").paths], ["b"]);
});

test("palette actions reach one SCM panel, even from a focused review pane", () => {
  const out = [], calls = [], shared = new Map();
  const { navigate, NAV } = functionsFrom(src("navigation"), {
    focused: () => ({ tab: "a" }), run: (...args) => out.push(args),
    shared: k => shared.get(k), setShared: (k, v) => shared.set(k, v),
  }, ["navigate", "NAV"]);
  assert.equal(navigate("open-graph"), true);
  assert.equal(navigate("open-graph"), true);
  assert.equal(navigate("wrap"), false);
  assert.equal(out.length, 2);
  assert.equal(out[0][1].stack, "panel-body");
  assert.equal(out[0][1].child, "git");
  assert.equal(out[1][1].id, "sidebar");
  const p = view(src("source-control"), { git });
  Object.assign(p, { root: "/work", on: null, context: "a", key: () => "a", index: new Map(),
    menu: data => calls.push(data.kind), review: name => calls.push(name) });
  p.command(shared.get(NAV), {});
  navigate("commit-menu", { root: "/elsewhere", sha: "a".repeat(40) });
  p.command(shared.get(NAV), {});
  assert.match(p.note.text, /repository/);
  navigate("commit-menu", { root: "/work", sha: "a".repeat(40) });
  p.command(shared.get(NAV), {});
  assert.deepEqual(calls, ["graph", "commit"]);
});

test("stage or unstage just one edit within a hunk, retaining CRLF and the missing final newline", async t => {
  const { cmd, init, put } = fixture(t);
  await init();
  cmd("config", "core.autocrlf", "false");
  const original = "a\r\nb\r\nc\r\nd", changed = "a\r\nextra\r\nB\r\nc\r\nD";
  put("file.txt", original);
  cmd("commit", "-am", "Use CRLF");
  put("file.txt", changed);
  const single = (nth, reverse) => {
    const text = cmd("diff", "-U3", "--full-index", ...(reverse ? ["--cached"] : []), "--", "file.txt");
    const parsed = diff.parse(text, false, true);
    assert.equal(parsed.hunks.length, 1);
    const patch = diff.hunkPatch(parsed, 0);
    assert.equal(diff.changePatch(patch, 2, reverse), null);
    const only = diff.changePatch(patch, nth, reverse);
    assert.ok(only);
    put("edit.patch", only);
    cmd("apply", "--cached", "--whitespace=nowarn", ...(reverse ? ["-R"] : []), "edit.patch");
    return cmd("show", ":file.txt");
  };
  for (const nth of [0, 1]) {
    cmd("reset", "-q", "--", "file.txt");
    const partial = nth ? "a\r\nb\r\nc\r\nD" : "a\r\nextra\r\nB\r\nc\r\nd";
    assert.equal(single(nth, false), partial);
    cmd("add", "file.txt");
    assert.equal(single(1 - nth, true), partial);
  }
});

test("line history keeps uncommitted lines distinct and accepts only Git object IDs", async t => {
  const { cmd, init, put } = fixture(t);
  const head = await init();
  put("file.txt", "original\nnew\n");
  const { parseBlame } = functionsFrom(src("blame"), git, ["parseBlame"]);
  const rows = parseBlame(cmd("blame", "--line-porcelain", "-L", "1,+801", "--", "file.txt"));
  assert.equal(rows[0].sha, head);
  assert.equal(rows[0].subject, "Initial");
  assert.equal(rows[1].sha, null);
  assert.equal(rows[1].number, 2);
  assert.equal(rows[1].code, "new");
  assert.equal(parseBlame("--help 1 1\n\tfake\n").length, 0);
});

test("per-hunk decisions preserve diff3 base, surrounding edits and CRLF", () => {
  const block = "<<<<<<< HEAD\r\na\r\n||||||| base\r\nb\r\n=======\r\nc\r\n>>>>>>> other\r\n";
  const text = "intro\r\n" + block + "edited\r\n" + block;
  const chunks = conflicts(text);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].base, "b\r\n");
  const first = resolveBlock(text, chunks[0], "both");
  assert.ok(markers(first));
  const last = resolveBlock(first, conflicts(first)[0], "theirs");
  assert.equal(last, "intro\r\na\r\nc\r\nedited\r\nc\r\n");
  assert.equal(markers(last), false);
  assert.ok(markers("<<<<<<< HEAD\nincomplete\n"));
});

test("dialog requests keep their Git revision, and commit-all requires a user choice", () => {
  const shared = new Map(), calls = [];
  const { request, take } = functionsFrom(src("ops"), { ...checks, shared: k => shared.get(k), setShared: (k,v) => shared.set(k,v) }, ["request", "take"]);
  request({ op: "tag", at: "a".repeat(40) });
  assert.equal(take(() => true).at, "a".repeat(40));
  assert.equal(take(() => true), null);
  const p = view(src("source-control"), { confirm: (...args) => calls.push(args) });
  Object.assign(p, { root: "/repo", on: null, message: "draft", status: { branch: "main", oid: "a".repeat(40), staged: [], unstaged: [{ path: "file" }] } });
  p.commit({});
  assert.equal(calls[0][3].all, true);
  assert.equal(calls[0][3].message, "draft");
  for (const url of ["--help", "ext::anything", "https://user:pass@example.org"]) assert.ok(workflow.formError({ op: "clone", url, folder: "example" }));
  assert.ok(workflow.formError({ op: "clone", url: "https://example.org/x.git", folder: "../x" }));
});

test("Git attachments quote one literal path and the exact staged, unstaged or untracked version", async t => {
  const { agentAttachment } = await import("../mods/git-diff/agent-context.js");
  const { root, init, cmd, put } = fixture(t);
  await init();
  const read = args => exec("git", args, { cwd: root });
  const path = "file.txt";
  put(path, "staged text\n");
  cmd("add", "--", path);
  put(path, "working text\n");
  put("other", "private unrelated file\n");
  const fresh = process.platform === "win32" ? "--output=surprise" : "--output=surprise * [x] 中";
  put(fresh, "new file");
  const before = readFileSync(join(root, ".git/index"));
  const file = { root, work: true, kind: "file", path, mark: "M" };
  const staged = await agentAttachment({ ...file, staged: true }, read);
  assert.match(staged.source, /Staged changes/);
  assert.match(staged.text, /-original\n\+staged text/);
  assert.doesNotMatch(staged.text, /working text/);
  const unstaged = await agentAttachment(file, read);
  assert.match(unstaged.text, /-staged text\n\+working text/);
  assert.doesNotMatch(unstaged.text, /original/);
  const untracked = await agentAttachment({ ...file, path: fresh, mark: "U" }, read);
  assert.match(untracked.text, /\+new file/);
  assert.doesNotMatch(untracked.text, /private unrelated/);
  assert.equal(existsSync(join(root, "surprise")), false);
  assert.ok((await agentAttachment({ ...file, mark: "U" }, read)).error);
  put(path, "a".repeat(12001));
  assert.match((await agentAttachment(file, read)).error, /12,000/);
  assert.deepEqual(readFileSync(join(root, ".git/index")), before);
  for (const changes of [{ path: "../away" }, { on: "remote" }, { work: false }, { path: "/outside" }])
    assert.ok((await agentAttachment({ ...file, ...changes }, assert.fail)).error);
});

test("Graph quotes a full commit ID and the whole message, with and without the log cache", async t => {
  const { agentAttachment } = await import("../mods/git-diff/agent-context.js");
  const { root, init, cmd } = fixture(t);
  await init();
  cmd("commit", "--allow-empty", "-qm", "subject", "-m", "one\ntwo");
  const [row] = git.parseLog(cmd(...git.logArgs(1)));
  const menu = { kind: "commit", root, sha: row.sha };
  const cached = await agentAttachment({ ...menu, info: row.info }, assert.fail);
  assert.ok(cached.source.includes(root) && cached.source.includes(row.sha));
  assert.equal(cached.text, "subject\n\none\ntwo");
  const direct = await agentAttachment(menu, args => exec("git", args, { cwd: root }));
  assert.deepEqual(direct, cached);
  assert.ok((await agentAttachment({ ...menu, sha: "--output=oops" }, assert.fail)).error);
});

test("the local SCM actions open a draft only after a stable read and do not persist content", async () => {
  const { agentAttachment } = await import("../mods/git-diff/agent-context.js");
  const { cx, settle } = events();
  const dialogs = [], reads = [], notices = [];
  const host = { wsl: "Ubuntu" };
  const { rows } = functionsFrom(src("menu"), {
    agentAttachment, settings: () => host, focused: () => ({ tab: "current" }), checking: () => false,
    exec: async (...args) => { reads.push(args); return { code: 0, stdout: "diff --git a/x b/x\n" }; },
    openOverlay: spec => dialogs.push(spec), notify: info => notices.push(info), ops: { request: assert.fail },
  }, ["rows"]);
  const attach = m => rows(m).find(r => r.label === "Add to Agent…");
  const file = { kind: "file", work: true, root: "/project", path: "x", tab: "current" };
  const commit = { kind: "commit", root: "/project", sha: "a".repeat(40), branches: [], info: { message: "message" } };
  assert.ok(!attach({ ...file, work: false }));
  for (const m of [commit, file]) assert.ok(!attach({ ...m, on: "remote" }));
  assert.equal(reads.length, 0);
  attach(commit).act(cx); await settle();
  assert.equal(dialogs[0].props.agentMessage.attachments[0].text, "message");
  attach(file).act(cx); await settle();
  assert.equal(dialogs[1].mod, "loopy-sessions");
  assert.match(dialogs[1].props.agentMessage.attachments[0].text, /diff --git/);
  attach(file).act(cx); host.wsl = "Other"; await settle();
  assert.equal(dialogs.length, 2);
  assert.equal(notices.length, 0);
});
