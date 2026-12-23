import test from "node:test";
import assert from "node:assert/strict";
import * as review from "../mods/git-diff/review.js";
import { events, functionsFrom, view } from "./mod-view.mjs";

const src = name => new URL("../mods/" + name + ".js", import.meta.url);

function workspace(root = "/repo", on = null, wsl = "Ubuntu") {
  const { cx, settle } = events(), timers = new Set(), reads = [], signals = [];
  const win = { active: true, visible: true, platform: "windows" };
  const ops = {}, host = {
    globalThis: {}, app: () => win, settings: () => ({ wsl }), ops, review,
    setShared: (name, update) => signals.push([name, update]),
    guard: async () => null, sh: async () => ({ code: 0 }), needsGit: () => false,
    writeTextFile: async () => {}, remote: { write: async () => {} },
  };
  const { WorkingTreeChanges } = functionsFrom(src("git-diff/working-tree"), { ...host }, ["WorkingTreeChanges"]);
  const editor = view(src("file-editor/main"), host);
  const save = (path = root + "/x", machine = on) =>
    editor.writeDoc({ path, on: machine, text: "updated", base: "old", dirty: true });
  cx.timer.after = (ms, fn) => {
    assert.ok(ms >= 0 && ms <= 250);
    timers.add(fn);
    return { cancel: () => timers.delete(fn) };
  };
  const panel = view(src("git-diff/source-control"), host);
  Object.assign(panel, {
    root, on, pin: { cwd: root, on }, choice: {}, drafts: new Map(), writers: new Map(),
    workChanges: new WorkingTreeChanges(), read: async () => reads.push("panel"),
    watch() {}, peek() {}, last: Date.now(), cost: 0,
  });
  panel.context = panel.key();
  const diff = view(src("git-diff/main"), host);
  Object.assign(diff, {
    req: { root, on, source: { kind: "work" } }, shown: () => true,
    workChanges: new WorkingTreeChanges(), read: async () => reads.push("diff"),
    listedAt: Date.now(), watching: root,
  });
  const draw = () => { panel.refreshChanges(cx); diff.refreshChanges(cx); };
  const fire = () => { for (const fn of [...timers]) { timers.delete(fn); fn(cx); } };
  return { save, reads, signals, draw, fire, win, cx, diff, panel, timers, settle, ops };
}

test("a save wakes idle panes without a render or a tick and unsubscribes closed views", async () => {
  const { save, panel, diff, cx, timers, fire, settle, reads } = workspace();
  for (const view of [panel, diff]) view.workChanges.listen(cx, cx => view.refreshChanges(cx));
  await save(); await save();
  assert.equal(timers.size, 2);
  fire(); fire(); await settle();
  assert.deepEqual(reads, ["panel", "diff"]);
  await save();
  diff.workChanges.close();
  fire(); fire(); await settle();
  assert.deepEqual(reads, ["panel", "diff", "panel"]);
  panel.workChanges.close();
  await save();
  assert.equal(timers.size, 0);
});

test("editor writes wake Git and a live WSL diff once, even when the filesystem watch stays silent", async () => {
  const { save, draw, fire, timers, settle, panel, diff, reads, cx } = workspace();
  for (let i = 0; i < 10; i++) {
    await save("/repo/" + i);
    draw();
  }
  // A delayed native watcher event does not start a second read.
  panel.stale = diff.stale = true;
  panel.tick(cx); diff.tick(cx);
  assert.equal(timers.size, 2);
  assert.deepEqual(reads, []);
  fire(); await settle();
  draw(); panel.tick(cx); diff.tick(cx);
  assert.deepEqual(reads, ["panel", "diff"]);
  assert.equal(timers.size, 0);
  assert.equal(typeof diff.changes, "function");
});

test("native Windows handles extended drive and UNC paths, WSL and remote Git preserve case", async () => {
  for (const [root, on, wsl, wrong, right] of [
    ["C:/Repo/", null, null, "C:/Repository/x", "\\\\?\\C:\\repo\\x"],
    ["//server/Repo", null, null, "//server/repo-old/x", "\\\\?\\UNC\\Server\\repo\\x"],
    ["/home/Repo", null, "Ubuntu", "/home/repo/x", "/home/Repo/x"],
    ["/Repo", "ssh", null, "/repo/x", "/Repo/x"],
  ]) {
    const { save, draw, timers, reads, fire, settle } = workspace(root, on, wsl);
    await save(wrong); await save(right, "other-machine"); draw();
    assert.equal(timers.size, 0);
    await save(right); draw(); fire(); await settle();
    assert.deepEqual(reads, ["panel", "diff"]);
  }
});

test("a hidden panel, inactive window or changed tab does no work and a live view catches up independently", async () => {
  const { save, draw, fire, settle, panel, diff, reads, timers, win, cx } = workspace();
  await save(); draw();
  win.active = false;
  fire(); panel.tick(cx); diff.tick(cx); draw();
  assert.equal(timers.size, 0);
  win.active = true;
  win.visible = false;
  draw(); fire();
  win.visible = true;
  panel.shows = () => false;
  draw();
  const original = diff.req;
  diff.req = { ...original, root: "/elsewhere" };
  fire(); await settle();
  assert.deepEqual(reads, []);
  diff.req = original;
  draw(); fire(); await settle();
  assert.deepEqual(reads, ["diff"]);
  panel.shows = () => true;
  draw(); fire(); await settle();
  assert.deepEqual(reads, ["diff", "panel"]);
  panel.tick(cx); diff.tick(cx);
  assert.equal(timers.size, 0);
});

test("writes made during Git reads survive completion and manual refresh cancels queued work", async () => {
  const { save, draw, fire, settle, panel, diff, reads, timers, cx } = workspace();
  let release;
  const inFlight = new Promise(resolve => { release = resolve; });
  panel.read = async () => { reads.push("panel"); await inFlight; };
  diff.read = async () => { reads.push("diff"); await inFlight; };
  await save(); draw();
  panel.refresh(cx); diff.lists(cx);
  assert.equal(timers.size, 0);
  await save(); draw(); fire();
  assert.equal(timers.size, 0);
  release(); await settle();
  assert.deepEqual(reads, ["panel", "diff"]);
  assert.ok(panel.workChanges.dirty && diff.workChanges.dirty);
  draw(); fire(); await settle();
  assert.deepEqual(reads, ["panel", "diff", "panel", "diff"]);
  await save(); draw();
  panel.close(); await diff.close();
  assert.equal(timers.size, 0);
});

test("the WSL diff has a slow fallback without a save, while fixed revisions and a native watch stay idle", async () => {
  for (const [wsl, watch, count] of [["Ubuntu", true, 1], [null, false, 1], [null, true, 0]]) {
    const { diff, cx, reads, settle, save, fire } = workspace("/repo", null, wsl);
    if (!watch) diff.watching = null;
    diff.listedAt = Date.now() - 16000;
    diff.tick(cx); await settle();
    assert.equal(reads.length, count);
    await save();
    for (const kind of ["commit", "compare", "branch", "stash", "history"]) {
      diff.req.source = { kind };
      diff.hist = { rev: "pinned", live: false };
      diff.stale = true;
      diff.tick(cx); diff.refreshChanges(cx); fire(); await settle();
      assert.equal(reads.length, count);
    }
  }
});

test("an operation finishing after a switch updates its original checkout and wakes its live diff only once", async () => {
  const { panel, diff, signals, ops, cx, fire, settle, reads } = workspace();
  ops.perform = async () => { panel.job = null; panel.root = "/next"; return {}; };
  await panel.act({ op: "stage", root: "/repo", on: null }, cx);
  assert.equal(signals.length, 1);
  const [[name, signal]] = signals;
  assert.equal(name, "loopy-git.status");
  assert.equal(signal.root, "/repo");
  assert.equal(signal.on, null);
  assert.equal(signal.op, "stage");
  for (let i = 0; i < 2; i++) {
    diff.refreshFromPanel(signal, cx);
    diff.refreshChanges(cx); fire(); await settle();
  }
  assert.deepEqual(reads, ["diff"]);
});

test("an inactive app catches up on first redraw even when external changes gave no signal", async () => {
  const { panel, diff, win, cx, draw, fire, settle, reads } = workspace();
  win.active = false;
  panel.tick(cx); diff.tick(cx);
  draw(); fire();
  assert.deepEqual(reads, []);
  win.active = true;
  draw(); fire(); await settle();
  panel.tick(cx); diff.tick(cx);
  assert.deepEqual(reads, ["panel", "diff"]);
});

test("a hunk edit signals the matching checkout after apply and coalesces with a save", async () => {
  for (const [group, op] of [["staged", "unstage"], ["unstaged", "stage"]]) {
    const { panel, diff, signals, save, cx, fire, reads, settle, timers } = workspace("/repo", "ssh");
    diff.cur = { path: "x", group };
    diff.doc = { stage: { patches: ["patch"], raw: "patch" } };
    diff.gitOf = async () => ({ code: 0, stdout: "patch" });
    diff.stageHunk(diff.doc, 0, cx);
    assert.equal(signals.length, 0);
    await settle();
    assert.equal(signals.length, 1);
    const [[name, index]] = signals;
    assert.equal(name, "loopy-git.index-changed");
    assert.deepEqual([index.root, index.on, index.op], ["/repo", "ssh", op]);
    panel.refreshChanges(cx, { ...index, on: null });
    assert.equal(timers.size, 0);
    panel.refreshChanges(cx, index);
    assert.equal(timers.size, 1);
    await save();
    panel.refreshChanges(cx, index);
    fire(); await settle();
    panel.refreshChanges(cx, index);
    assert.equal(timers.size, 0);
    assert.deepEqual(reads, ["diff", "panel"]);
  }
});
