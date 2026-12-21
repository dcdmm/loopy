import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL("../mods/file-explorer/" + name + ".js", import.meta.url);
const ops = functionsFrom(source("ops"), {}, ["under", "parent", "base", "within"]);
const SAVES = Symbol.for("loopy.fileSaves.v1");
const clean = { code: 0, stdout: "" };
const changed = { code: 0, stdout: " M file\0" };

// Deterministic Herdr task handles. A pending Git call stays blocked until
// released by the test, regardless of how long the test machine takes.
function fixture({ native = false, count = 8 } = {}) {
  const { cx, settle } = events(), memory = {};
  const root = native ? "C:/home" : "/home";
  const names = Array.from({ length: count }, (_, i) => "repo" + i);
  const stack = { type: "stack", active: "files", children: [{ id: "files", content: { mod: "file-explorer" } }] };
  const f = {
    cx, settle, stack, names, root, cwd: root, time: 1000, active: true,
    status: () => clean, roots: [], scans: [], listings: 0, busy: 0, peak: 0,
    save(name) {
      (memory[SAVES] ??= []).push({ path: root + "/" + name + "/file", on: null, at: f.time });
      f.panel.refreshSaved(cx);
    },
    async until(done) {
      for (let i = 0; i < 60 && !done(); i++) await cx.sleep(1);
      assert.ok(done());
    },
    async poll(ms = 11000) {
      f.time += ms;
      f.panel.refreshIfDue(cx);
      await settle();
    },
  };
  const spawn = cx.spawn;
  cx.spawn = fn => {
    let done = false;
    spawn(async cx => { try { await fn(cx); } finally { done = true; } });
    return { is_done: () => done };
  };
  cx.sleep = async ms => {
    await new Promise(resolve => setImmediate(resolve));
    f.time += ms;
  };
  const host = {
    globalThis: memory, Date: { now: () => f.time }, ops, checking: () => false,
    window: () => ({ platform: "windows", active: f.active }), settings: () => native ? {} : { wsl: "Ubuntu" },
    shared: () => null, spaces: () => [{ active: true, folder: f.cwd }], layout: () => stack,
    panes: () => [], focused: () => ({}), appHome: () => "C:/Herdr", readTextFile: async () => "# scan",
    async exec(cmd, args, options) {
      if (cmd !== "git") {
        f.listings++;
        const listing = JSON.parse(args.at(-1)).map(path => [path, path ? [["file", "f"]]
          : f.cwd === root ? names.map(name => [name, name === f.noMarker ? "d" : "g"]) : []]);
        return { code: 0, stdout: JSON.stringify({ listing, ahead: [] }) };
      }
      const name = ops.base(options.cwd);
      if (args[0] === "rev-parse") {
        if (!args.includes("--show-prefix")) return { code: 1 };
        f.roots.push(name);
        return name === f.invalid ? { code: 1 } : { code: 0, stdout: options.cwd + "\n\n" };
      }
      f.scans.push(name);
      f.peak = Math.max(f.peak, ++f.busy);
      try { return await f.status(name); } finally { f.busy--; }
    },
  };
  const panel = f.panel = view(source("main"), { ...host, ...functionsFrom(source("exclude"), { ...host }, ["currentExcludes"]) });
  panel.watchRoot = () => {};
  panel.inLayout = true;
  panel.saved = new Map([[JSON.stringify({ cwd: root, on: null }), { folders: new Set(names) }]]);
  panel.refresh(cx);
  return f;
}

for (const native of [false, true]) test((native ? "Windows" : "WSL") + " publishes the saved checkout before blocked siblings", async () => {
  const f = fixture({ native });
  await f.settle();
  const gate = Promise.withResolvers();
  f.scans.length = 0;
  f.status = name => name === "repo7" ? changed : gate.promise;
  f.time += 11000;
  f.panel.refreshIfDue(f.cx);
  try {
    await f.until(() => f.busy === 2);
    assert.equal(f.roots.length, 8, "warm poll reuses verified markers");
    f.save("repo7");
    await f.until(() => f.panel.nestedGit.get("repo7").rootMark === "M");
    assert.equal(f.busy, 2);
    assert.equal(f.peak, 3);
    assert.deepEqual(f.scans, ["repo0", "repo1", "repo7"]);
  } finally {
    gate.resolve(clean);
    await f.settle();
  }
  assert.equal(f.scans.length, 8, "the normal scan reused the saved checkout");
  assert.equal(f.panel.nestedGit.get("repo7").rootMark, "M");
  assert.equal(f.panel.loading, false);
  assert.equal(f.panel.context.saving, false);
});

test("a save in the first checkout survives a later full-scan completion", async () => {
  const f = fixture({ count: 3 });
  const gate = Promise.withResolvers();
  f.status = name => name === "repo1" ? gate.promise : clean;
  try {
    await f.until(() => f.scans.includes("repo2"));
    f.status = () => changed;
    f.save("repo0");
    await f.until(() => f.panel.nestedGit.get("repo0").rootMark === "M");
  } finally {
    gate.resolve(clean);
    await f.settle();
  }
  assert.equal(f.panel.nestedGit.get("repo0").rootMark, "M");
  assert.equal(f.panel.nestedGit.get("repo1").rootMark, undefined);
});

test("hidden Files defers overdue polls and saves, then catches up on show", async () => {
  const f = fixture({ count: 2 });
  f.stack.active = "git";
  await f.settle();
  f.status = () => changed;
  f.save("repo0");
  const before = f.listings;
  await f.poll();
  assert.equal(f.listings, before);
  assert.equal(f.scans.length, 0);
  f.stack.active = "files";
  f.stack.hidden = true;
  await f.poll();
  assert.equal(f.listings, before);
  f.stack.hidden = false;
  await f.poll(1);
  f.panel.refreshSaved(f.cx);
  await f.settle();
  assert.equal(f.listings, before + 1);
  assert.equal(f.scans.length, 2);
  assert.equal(f.panel.nestedGit.get("repo0").rootMark, "M");
});

test("a folded checkout is not revived by a late scan and reopens with fresh marks", async () => {
  const f = fixture({ count: 2 });
  const gate = Promise.withResolvers();
  f.status = name => name === "repo0" ? gate.promise : clean;
  try {
    await f.until(() => f.scans.length === 2);
    f.panel.toggle("repo0", f.cx);
  } finally {
    gate.resolve(clean);
    await f.settle();
  }
  assert.equal(f.panel.nestedGit.has("repo0"), false);
  f.status = () => changed;
  f.save("repo0");
  f.panel.toggle("repo0", f.cx);
  await f.settle();
  assert.equal(f.panel.nestedGit.get("repo0").rootMark, "M");
  assert.deepEqual(f.scans, ["repo0", "repo1", "repo0"]);
});

test("a marker disappearing, returning, or failing validation invalidates its cached root", async () => {
  const f = fixture({ count: 2 });
  await f.settle();
  f.noMarker = "repo0";
  await f.poll();
  assert.equal(f.panel.nestedGit.has("repo0"), false);
  f.noMarker = null;
  f.invalid = "repo0";
  await f.poll();
  assert.equal(f.panel.nestedGit.has("repo0"), false);
  f.invalid = null;
  await f.poll();
  assert.equal(f.panel.nestedGit.get("repo0").checkout, "/home/repo0");
  assert.deepEqual(f.roots.toSorted(), ["repo0", "repo0", "repo0", "repo1"]);
  await f.poll(61000);
  assert.equal(f.roots.length, 6);
});

test("switching projects rejects both background and targeted late results", async () => {
  const f = fixture({ count: 4 });
  const gate = Promise.withResolvers();
  f.status = () => gate.promise;
  try {
    await f.until(() => f.busy === 2);
    f.save("repo3");
    await f.until(() => f.busy === 3);
    f.cwd = "/other";
    f.panel.refresh(f.cx);
  } finally {
    gate.resolve(changed);
    await f.settle();
  }
  assert.equal(f.panel.root, "/other");
  assert.equal(f.panel.nestedGit.size, 0);
  assert.equal(f.scans.length, 3);
  assert.equal(f.panel.loading, false);
});

test("an external change arriving mid-poll still causes a follow-up read", async () => {
  const f = fixture({ count: 2 });
  const gate = Promise.withResolvers();
  f.status = () => gate.promise;
  try {
    await f.until(() => f.busy === 2);
    f.panel.context.dirtyAt = f.time + 1;
  } finally {
    gate.resolve(clean);
    await f.settle();
  }
  assert.ok(f.panel.context.dirtyAt);
  f.status = () => changed;
  await f.poll(100);
  assert.equal(f.listings, 2);
  assert.equal(f.panel.context.dirtyAt, 0);
  assert.equal(f.panel.nestedGit.get("repo1").rootMark, "M");
});

test("a forced refresh during both kinds of scan settles once and drops obsolete results", async () => {
  const f = fixture({ count: 4 });
  const gate = Promise.withResolvers();
  f.status = () => gate.promise;
  try {
    await f.until(() => f.busy === 2);
    f.save("repo3");
    await f.until(() => f.busy === 3);
    f.panel.refresh(f.cx, true);
    f.status = () => clean;
  } finally {
    gate.resolve(changed);
    await f.settle();
  }
  assert.equal(f.listings, 2);
  assert.ok([...f.panel.nestedGit.values()].every(git => !git.rootMark));
  assert.equal(f.panel.loading, false);
  assert.equal(f.panel.context.saving, false);
  assert.equal(f.panel.again, false);
});

test("an interrupted scan resumes without waiting for a new watch event", async () => {
  const f = fixture({ count: 5 });
  await f.settle();
  const gate = Promise.withResolvers();
  f.status = () => gate.promise;
  f.scans.length = 0;
  f.time += 11000;
  f.panel.refreshIfDue(f.cx);
  try {
    await f.until(() => f.busy === 2);
    f.panel.context.watch = {};
    f.active = false;
  } finally {
    gate.resolve(clean);
    await f.settle();
  }
  assert.equal(f.scans.length, 2);
  f.active = true;
  f.status = () => changed;
  await f.poll(1);
  assert.equal(f.panel.nestedGit.get("repo4").rootMark, "M");
});
