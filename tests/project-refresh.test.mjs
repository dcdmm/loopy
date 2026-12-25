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
