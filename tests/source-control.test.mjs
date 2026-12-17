import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { functionsFrom, view } from "./mod-view.mjs";
import * as git from "../mods/git-diff/git.js";
import * as diff from "../mods/git-diff/diff.js";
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
const checks = functionsFrom(src("git-guard"), { sh }, ["guard", "probe"]);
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
    git, ops: { probe: async () => null, below: async () => nested },
    div: element, h_flex: element, v_flex: element,
    confirm: (_title, _detail, _button, request) => calls.push(request),
    promptFor: request => calls.push(request),
  });
  const cwd = "/work/new folder", on = "remote";
  Object.assign(panel, { pin: { cwd, on }, choice: {}, bad: new Set(), pending: {} });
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
  nested.push(cwd + "/app");
  await panel.read(cwd, on, panel.context);
  assert.equal(panel.choice[panel.folder()], nested[0]);
  click("init-repo");
  assert.equal(calls.length, 2);
  clicks.clear();
  panel.welcome({});
  assert.equal(clicks.size, 0);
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
  await ok("worktree-remove", { folder: trees[1].path });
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
  assert.equal(out[0][1].child, "git");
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
