import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events, functionsFrom } from "./mod-view.mjs";
import { locations } from "../mods/loopy-projects/tree.js";

const source = new URL("../mods/loopy-projects/spaces.js", import.meta.url);
const key = (cwd, on = null) => JSON.stringify([on, cwd]);
function projectList(host, cx = {}) {
  const { SpaceList } = functionsFrom(source, {
    locations, checking: () => true, settings: () => ({ wsl: "Ubuntu" }),
    hc: async () => ({ code: 0, stdout: '{"machines":[]}' }),
    localStorage: { getItem: () => null }, ...host,
  }, ["SpaceList"]);
  const list = new SpaceList(cx, false);
  list.watch = () => {};
  return list;
}

test("one WSL call reads project refs, including linked, detached and untracked branches", { skip: process.platform === "win32" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "loopy refs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "main '$name\nfolder"), linked = join(root, "work tree");
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
      "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git(root, "init", "-q", "-b", "main", main);
  const calls = [];
  const list = projectList({
    exec: async (cmd, args, { cwd, on }) => {
      calls.push([cmd, cwd, on]);
      const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    },
  });
  async function scan(cwd) {
    const start = calls.length;
    await list.check(key(cwd), {});
    assert.deepEqual(calls.slice(start), [["/bin/sh", cwd, null]]);
    return list.git[key(cwd)];
  }
  const empty = await scan(main);
  assert.equal(empty.top, main);
  assert.equal(empty.branch, "main");
  assert.equal(empty.ahead, null);
  git(main, "commit", "-qm", "root", "--allow-empty");
  git(main, "worktree", "add", "-qb", "topic", linked);
  git(linked, "branch", "--set-upstream-to=main");
  git(linked, "commit", "-qm", "next", "--allow-empty");
  const work = await scan(linked);
  assert.deepEqual([work.branch, work.ahead, work.behind, work.linked, work.repo], ["topic", 1, 0, true, empty.repo]);
  git(linked, "checkout", "-q", "--detach");
  const detached = await scan(linked);
  assert.deepEqual([detached.branch, detached.ahead, detached.behind], ["(detached)", null, null]);
  assert.equal(await scan(root), null);
  assert.equal(list.unsure.has(key(root)), false);
});

test("remote projects and a partial WSL reply still use individual Git calls", async () => {
  for (const on of [null, "build"]) {
    const calls = [];
    const list = projectList({
      exec: async (cmd, args, options) => {
        calls.push([cmd, options.on]);
        if (cmd === "/bin/sh") return { code: 0, stdout: "/broken\n\0" };
        const output = { "--show-toplevel": "/p", "--git-common-dir": "/p/.git", HEAD: "refs/heads/main", "HEAD...@{upstream}": "2 3" };
        return { code: 0, stdout: output[args.at(-1)] + "\n" };
      },
    });
    const k = key("/p", on);
    await list.check(k, {});
    assert.deepEqual(calls, [...(on ? [] : [["/bin/sh", null]]), ...Array(4).fill(["git", on])]);
    assert.deepEqual([list.git[k].branch, list.git[k].ahead, list.git[k].behind], ["main", 2, 3]);
  }
});

function pausedProjects(count) {
  const { cx, settle } = events();
  const spaces = Array.from({ length: count }, (_, i) => ({ id: String(i), folder: "/r" + i, tabs: [] }));
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const list = projectList({
    window: () => ({ visible: true, active: true }), spaces: () => spaces, machines: () => [], panes: () => [],
    exec: async (_cmd, _args, { cwd }) => {
      calls.push(cwd);
      await gate;
      return { code: 0, stdout: [cwd + "\n", cwd + "/.git\n", "refs/heads/main\n", "", ""].join("\0") };
    },
  });
  return { list, calls, cx, settle, release };
}

test("a slow initial project read covers repeated ticks and projects waiting for a slot", async () => {
  const { list, calls, cx, settle, release } = pausedProjects(8);
  list.checkNew(cx);
  assert.equal(calls.length, 6);
  for (let n = 0; n < 5; ++n) list.checkNew(cx);
  release();
  await settle();
  assert.deepEqual(calls, Array.from({ length: 8 }, (_, i) => "/r" + i));
  assert.equal(Object.keys(list.git).length, 8);
  list.checkNew(cx);
  assert.equal(calls.length, 8);
});

test("a real refresh during an in-flight read gets one trailing read", async () => {
  const { list, calls, cx, settle, release } = pausedProjects(2);
  list.checkNew(cx);
  list.refreshGit([key("/r1")], cx);
  list.checkNew(cx);
  list.refreshGit([key("/r1")], cx);
  release();
  await settle();
  assert.deepEqual(calls, ["/r0", "/r1", "/r1"]);
});

function tracker(host = {}) {
  const { cx, settle } = events();
  const win = { visible: true, active: true };
  const body = { id: "panel-body", active: "projects" };
  const side = { id: "sidebar", children: [{ id: "sidebar-content", children: [body] }] };
  const live = [{ name: null, layout: "ready" }];
  const ui = { window: () => win, layout: () => ({ children: [side] }) };
  const { projectsVisible } = functionsFrom(new URL("../mods/loopy-projects/activity.js", import.meta.url),
    ui, ["projectsVisible"]);
  let now = 0, timer;
  const counts = { machines: 0, redraw: 0 };
  cx.notify = () => { counts.redraw++; };
  cx.timer.every = (delay, fn) => {
    assert.equal(delay, 250);
    assert.equal(timer, undefined);
    timer = fn;
    return { cancel() { timer = undefined; } };
  };
  const list = projectList({
    ...ui, projectsVisible, checking: () => false, machines: () => live, Date: { now: () => now },
    spaces: () => [], panes: () => [],
    hc: async () => { counts.machines++; return { code: 0, stdout: '{"machines":[]}' }; },
    ...host,
  }, cx);
  const tick = async ms => { now += ms; timer?.(cx); await settle(); };
  return { list, cx, counts, live, side, win, body, tick, running: () => Boolean(timer) };
}

test("local projects retain slow offline discovery, live remote transitions are immediate", async () => {
  const { tick, live, counts } = tracker();
  await tick(250);
  for (let i = 0; i < 19; i++) await tick(15000);
  assert.deepEqual(counts, { machines: 1, redraw: 1 });
  await tick(15000);
  assert.deepEqual(counts, { machines: 2, redraw: 1 });
  live.push({ name: "build", layout: "loading" });
  await tick(250);
  assert.equal(counts.machines, 3);
  await tick(15000);
  assert.equal(counts.machines, 4);
  live.pop();
  await tick(250);
  await tick(15000);
  assert.equal(counts.machines, 5);
});

test("a failed machine check retries and an offline remote retains the normal cadence", async () => {
  let calls = 0;
  const { tick, list } = tracker({ hc: async () => ++calls === 1 ? { code: 1 }
    : { code: 0, stdout: '{"machines":[{"name":"build","state":"unreachable"}]}' } });
  await tick(250);
  assert.equal(list.machinesLoaded, false);
  await tick(15000);
  assert.equal(list.machines[0].name, "build");
  await tick(15000);
  assert.equal(calls, 3);
});

test("hidden, inactive and minimized Projects stop timers and replay a ref change once on return", async () => {
  let checks = 0;
  const state = tracker({
    spaces: () => [{ id: "p", folder: "/p", tabs: [] }],
    watchFolder: async () => ["/p/.git/HEAD"],
    exec: async () => { checks++; return { code: 0, stdout: ["/p\n", "/p/.git\n", "main\n", "", ""].join("\0") }; },
  });
  const { tick, list, cx, body, side, win, running } = state;
  await tick(250);
  for (const [target, prop, value] of [[body, "active", "git"], [side, "hidden", true],
    [win, "active", false], [win, "visible", false]]) {
    const previous = target[prop];
    target[prop] = value;
    await tick(250);
    list.resume(cx, side);
    assert.equal(running(), false);
    const before = checks;
    // Only the first notification has to be retained while the panel sleeps.
    Object.getPrototypeOf(list).watch.call(list, "/p/.git", cx);
    await tick(500);
    assert.equal(checks, before);
    target[prop] = previous;
    list.resume(cx, side);
    list.resume(cx, side);
    await tick(250);
    await tick(250);
    assert.equal(checks, before + 1);
  }
});
