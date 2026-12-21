import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL("../mods/file-explorer/" + name + ".js", import.meta.url);
const ops = functionsFrom(source("ops"), {}, ["under", "parent", "base", "within"]);
const SAVES = Symbol.for("loopy.fileSaves.v1");
const EMPTY = { code: 0, stdout: "" };

function fixture({ cwd = "/demo", on = null, native = false, memory = {}, status = () => EMPTY } = {}) {
  const { cx, settle } = events(), calls = [];
  let active = true, time = 1000;
  // Simulate Herdr task handles and advance the Git coalescing timer deterministically.
  const spawn = cx.spawn;
  cx.spawn = fn => {
    let done = false;
    spawn(async cx => { try { await fn(cx); } finally { done = true; } });
    return { is_done: () => done };
  };
  cx.sleep = async ms => {
    await new Promise(resolve => setImmediate(resolve));
    time += ms;
  };
  const host = {
    globalThis: memory, Date: { now: () => time }, ops, checking: () => false,
    window: () => ({ platform: "windows", active }), settings: () => native ? {} : { wsl: "Ubuntu" },
    shared: key => memory[key] ?? null, spaces: () => [{ active: true, machine: on, folder: cwd }],
    panes: () => [], focused: () => ({}), appHome: () => "C:/Herdr", readTextFile: async () => "# scan",
    async exec(cmd, args, options) {
      if (cmd !== "git") {
        calls.push("list");
        return { code: 0, stdout: JSON.stringify({ listing: [["", []]], ahead: [] }) };
      }
      if (args[0] === "rev-parse") {
        calls.push("root");
        return { code: 0, stdout: options.cwd + "\n" };
      }
      assert.ok(args.includes("status"));
      calls.push([options.cwd, options.on]);
      return status(options.cwd);
    },
  };
  const panel = view(source("main"), { ...host, ...functionsFrom(source("exclude"), { ...host }, ["currentExcludes"]) });
  panel.watchRoot = () => {};
  panel.saved = new Map();
  const visit = next => { cwd = next; panel.refresh(cx); };
  const save = (path, opts) => (memory[SAVES] ??= []).push({ path, on, at: time, ...opts });
  const sync = () => panel.refreshSaved(cx);
  const waitForCalls = async count => {
    for (let i = 0; i < 20 && calls.length < count; i++) await cx.sleep(1);
    assert.equal(calls.length, count);
  };
  return { panel, host, visit, save, calls, cx, settle, sync, waitForCalls, blur() { active = false; } };
}

test("excluded changes never spend the tree's badge budget or color a visible ancestor", async () => {
  const hidden = Array.from({ length: 5001 }, (_, i) => "?? src/out/" + i + ".js\0").join("");
  const memory = {}, status = { code: 0, stdout: hidden + "?? visible.py\0!! cache/\0" };
  const f = fixture({ memory, status: () => status });
  f.visit("/demo");
  await f.settle();
  const { panel } = f;
  assert.equal(panel.git.marks["/demo/visible.py"]?.mark, "U");
  assert.equal(Object.keys(panel.git.marks).length, 1);
  assert.equal(panel.git.changed["/demo/src"], undefined);
  assert.ok(panel.git.ignored.has("/demo/cache"));
  memory["files.excludeEnabled"] = false;
  panel.syncExcludes(f.cx);
  await f.settle();
  assert.equal(panel.git.marks["/demo/src/out/0.js"].mark, "U");
  assert.equal(Object.keys(panel.git.marks).length, 5000);
  assert.ok(status.stdout.startsWith(hidden)); // Only the view is filtered.
});

test("folder and nested checkout badges apply rules relative to the displayed folder", () => {
  const { host } = fixture({ native: true });
  const { gitMarks } = functionsFrom(source("main"), { ...host, View: class {} }, ["gitMarks"]);
  const { compileExcludes } = functionsFrom(source("exclude"), { ...host }, ["compileExcludes"]);
  const exclude = compileExcludes({ "build/*": true, "proj/out": true }, true);
  const status = { code: 0, stdout: " M elsewhere/item\0 M src/BUILD/log\0?? src/new\0!! src/cache/\0!! other/\0" };
  const sub = gitMarks(status, "C:/Repo", "C:/Repo", { cwd: "C:/repo/src", exclude });
  assert.deepEqual(Object.keys(sub.marks), ["C:/repo/src/new"]);
  assert.equal(sub.marks["C:/repo/src/new"].path, "src/new");
  assert.deepEqual([...sub.ignored], ["C:/repo/src/cache"]);
  const within = gitMarks(status, "C:/Repo", "C:/Repo", { cwd: "C:/Repo/other/deeper", exclude });
  assert.ok([...within.ignored].some(path => ops.within("C:/Repo/other/deeper", path)));
  const nested = gitMarks({ code: 0, stdout: " M out/log\0?? keep\0" }, "C:/Home/proj", "D:/linked", { cwd: "C:/Home", exclude });
  assert.equal(nested.checkout, "D:/linked");
  assert.equal(nested.rootMark, "U");
  assert.equal(nested.marks["C:/Home/proj/keep"].path, "keep");
  assert.equal(nested.changed["C:/Home/proj/out"], undefined);
});

test("Git updates invalidate only the matching checkout and relist on branch changes", async () => {
  const memory = { "loopy-git.status": { root: "C:/Repo", op: "switch", at: 50 } };
  const f = fixture({ native: true, memory, status: () => ({ code: 0, stdout: "M  file\0" }) });
  f.visit("C:/Repo");
  await f.settle();
  f.calls.length = 0;
  const check = async () => { f.panel.refreshIfDue(f.cx); await f.settle(); };
  memory["loopy-git.index-changed"] = { root: "C:/Repo", op: "stage", on: "server", at: 1000 };
  await check();
  assert.deepEqual(f.calls, []);
  memory["loopy-git.index-changed"] = { root: "c:\\repo", op: "stage", at: f.host.Date.now() };
  memory["loopy-git.status"] = { root: "C:/Repo", op: "commit", at: f.host.Date.now() };
  await check(); await check();
  assert.deepEqual(f.calls, [["C:/Repo", null]]);
  f.calls.length = 0;
  f.panel.shows = () => false;
  memory["loopy-git.status"] = { root: "C:/Repo", op: "switch", at: f.host.Date.now() };
  await check();
  assert.deepEqual(f.calls, []);
  f.panel.shows = () => true;
  await check(); await check();
  assert.deepEqual(f.calls, ["root", "list", ["C:/Repo", null]]);
});

test("editor saves bypass the cooldown, merge per repository and clear file and ancestor marks on undo", async () => {
  let status = EMPTY;
  const f = fixture({ status: () => status });
  const { panel, cx } = f;
  f.visit("/demo");
  await f.settle();
  f.calls.length = 0;
  panel.context.watchAt = Infinity;
  const poll = panel.context.pollAt;
  panel.context.cache.set("src", {});
  panel.rowIndex = ["stale"];
  f.blur(); // A final autosave may complete just after switching windows.
  status = { code: 0, stdout: " M src/file\0?? new\0!! cache/\0" };
  f.save("/demo/src/file");
  f.save("/demo/new");
  f.sync();
  f.sync();
  await f.settle();
  assert.deepEqual(f.calls, [["/demo", null]]);
  assert.equal(panel.git.marks["/demo/src/file"].mark, "M");
  assert.equal(panel.git.marks["/demo/new"].mark, "U");
  assert.ok(panel.git.ignored.has("/demo/cache"));
  assert.equal(panel.git.changed["/demo/src"], "M");
  assert.equal(panel.rowIndex, null);
  assert.equal(panel.context.pollAt, poll);
  assert.ok(panel.context.cache.has("src"));
  status = EMPTY;
  f.save("/demo/src/file");
  f.sync();
  await f.settle();
  f.sync();
  panel.refreshIfDue(cx);
  assert.equal(panel.git.marks["/demo/src/file"], undefined);
  assert.equal(panel.git.changed["/demo/src"], undefined);
  assert.deepEqual(f.calls, [["/demo", null], ["/demo", null]]);
});

test("use only the deepest matching checkout and distinguish machines, case and sibling paths", async () => {
  const f = fixture({ status: () => ({ code: 0, stdout: " M file\0" }) });
  f.save("/demo/old");
  f.visit("/demo");
  await f.settle();
  f.calls.length = 0;
  const { panel } = f;
  for (const folder of ["src/lib", "src", "src2"]) {
    panel.folders.add(folder);
    panel.nestedGit.set(folder, { root: "/demo/" + folder, checkout: "/real/" + folder });
  }
  f.save("/demo/src/file", { on: "remote" });
  f.save("/demo2/file");
  f.save("/DEMO/other");
  f.sync();
  await f.settle();
  assert.deepEqual(f.calls, []);
  f.save("/demo/src/lib/file");
  f.sync();
  await f.settle();
  assert.deepEqual(f.calls, [["/real/src/lib", null]]);
  assert.equal(panel.nestedGit.get("src/lib").marks["/demo/src/lib/file"].mark, "M");
  assert.equal(panel.nestedGit.get("src").marks, undefined);
});

test("a save during a scan gets a follow-up, and a project switch rejects a late result", async () => {
  let pending;
  const f = fixture({ status: () => pending?.promise ?? EMPTY });
  f.visit("/demo");
  await f.settle();
  f.calls.length = 0;
  pending = Promise.withResolvers();
  f.save("/demo/file");
  f.sync();
  await f.waitForCalls(1);
  f.save("/demo/file");
  f.sync();
  pending.resolve({ code: 0, stdout: " M file\0" });
  pending = null;
  await f.settle();
  f.sync();
  await f.settle();
  assert.deepEqual(f.calls, [["/demo", null], ["/demo", null]]);
  assert.equal(f.panel.git.rootMark, undefined);
  pending = Promise.withResolvers();
  f.save("/demo/file");
  f.sync();
  await f.waitForCalls(3);
  f.visit("/other");
  pending.resolve({ code: 0, stdout: " M file\0" });
  pending = null;
  await f.settle();
  assert.equal(f.panel.root, "/other");
  assert.equal(f.panel.git.rootMark, undefined);
  assert.equal(f.panel.loading, false);
});

test("two panels see the same save but share a single Git scan", async () => {
  const memory = {}, a = fixture({ memory }), b = fixture({ memory });
  a.visit("/demo");
  b.visit("/demo");
  await Promise.all([a.settle(), b.settle()]);
  a.calls.length = b.calls.length = 0;
  a.save("/demo/file");
  a.sync();
  b.sync();
  await Promise.all([a.settle(), b.settle()]);
  assert.deepEqual([...a.calls, ...b.calls], [["/demo", null]]);
  assert.equal(a.panel.context.lastSave, b.panel.context.lastSave);
});

test("recreating a missing file triggers a directory read, while failed Git scans keep existing marks", async () => {
  let status = { code: 0, stdout: " M file\0" };
  const f = fixture({ status: () => status });
  f.visit("/demo");
  await f.settle();
  f.calls.length = 0;
  status = { code: 1 };
  f.save("/demo/file");
  f.sync();
  await f.settle();
  assert.equal(f.panel.git.rootMark, "M");
  assert.deepEqual(f.calls, [["/demo", null]]);
  status = EMPTY;
  f.save("/demo/file", { created: true });
  f.sync();
  await f.settle();
  assert.equal(f.calls.filter(v => v === "list").length, 1);
  assert.equal(f.panel.git.rootMark, undefined);
});

test("Windows recognizes only the paired atomic write and still processes later external changes", async () => {
  const f = fixture({ native: true });
  f.visit("C:/Demo");
  await f.settle();
  f.calls.length = 0;
  f.save("c:\\DEMO\\src\\file");
  f.sync();
  await f.settle();
  assert.deepEqual(f.calls, [["C:/Demo", null]]);
  const { editorWrite } = functionsFrom(source("main"), { ...f.host, View: class {} }, ["editorWrite"]);
  const file = "\\\\?\\C:\\Demo\\src\\file", tmp = "C:/Demo/src/.herdr-app-write-1234";
  const watch = paths => editorWrite(f.panel.context, paths);
  assert.equal(watch([file]), false);
  assert.equal(watch([file, tmp, "C:/Demo/src/new"]), false);
  assert.equal(watch([file, "C:/Demo/.herdr-app-write-1234"]), false);
  assert.equal(watch([tmp, file]), true);
  assert.equal(watch([file, tmp]), false);
  assert.equal(watch([file]), false);
  f.save("C:/Demo/src/file");
  await f.cx.sleep(600);
  assert.equal(watch([file, tmp]), false);
});
