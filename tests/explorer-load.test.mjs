import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const ops = functionsFrom(source("ops"), {}, ["under", "parent", "base", "within"]);
const result = (listing, ahead = []) => ({ code: 0, stdout: JSON.stringify({ listing, ahead }) });

test("exclusions match full relative segments and never interpret regex syntax", () => {
  const { compileExcludes, DEFAULT_EXCLUDES } = functionsFrom(source("exclude"), {}, ["compileExcludes", "DEFAULT_EXCLUDES"]);
  const defaults = compileExcludes(DEFAULT_EXCLUDES);
  for (const name of ["__pycache__", ".idea", ".ipynb_checkpoints", "out", "target"]) {
    assert.ok(defaults.matches(name));
    assert.ok(defaults.matches("nested/" + name + "/file"));
    assert.ok(!defaults.matches(name + "-notes"));
  }
  const rules = { "out": true, "**/*.tmp": true, "src/**/b?/cache": true, "a[b].js": true,
    "auto/**": true, "**/keep": false, "docs\\*.md": true };
  const { matches } = compileExcludes(rules);
  for (const p of ["out", "lib/测试.tmp", "src/bx/cache", "src/lib/b1/cache/x", "a[b].js", "auto", "docs/readme.md"])
    assert.ok(matches(p), p);
  for (const p of ["src/out", "abc.TMP", "src/b12/cache", "ab.js", "keep", "docs/more/file.md"])
    assert.ok(!matches(p), p);
  assert.ok(compileExcludes(rules, true).matches("SRC/Lib/B1/Cache"));
  assert.ok(!compileExcludes({}).matches("__pycache__"));
});

function explorer(exec, extra = {}) {
  const { cx, settle } = events();
  let cwd = "/demo";
  const host = {
    ops, exec, window: () => ({ platform: "windows", active: true }),
    shared: () => null, layoutOptions: () => ({}),
    settings: () => ({ wsl: "Ubuntu" }), appHome: () => "C:/Herdr", readTextFile: async () => "# scan",
    spaces: () => [{ id: "project", active: true, folder: cwd }], panes: () => [],
    focused: () => ({}), checking: () => false, ...extra,
  };
  const panel = view(source("main"), { ...host, ...functionsFrom(source("exclude"), { ...host }, ["currentExcludes"]) });
  panel.saved = new Map();
  panel.watchRoot = () => {};
  const visit = path => { cwd = path; panel.refresh(cx); };
  return { panel, cx, settle, visit };
}

test("Files reads open folders together and shows prefetched rows synchronously, even after folding", async () => {
  const calls = [];
  const { panel, visit, cx, settle } = explorer(async (cmd, args) => {
    if (cmd === "git") return { code: 1 };
    calls.push([cmd, args.at(-2), JSON.parse(args.at(-1))]);
    return result([["", [["src", "d"]]]], [["src", [["b", "f"], ["lib", "d"]]], ["src/lib", [["a", "f"]]]]);
  });
  visit("/demo");
  await settle();
  for (let i = 0; i < 2; i++) {
    panel.toggle("src", cx);
    assert.equal(panel.entries.get("src")[0].name, "lib");
    panel.toggle("src/lib", cx);
    assert.equal(panel.entry("src/lib/a").dir, false);
    if (!i) panel.toggle("src", cx);
  }
  assert.deepEqual(calls, [["python3", "/demo", [""]]]);
  assert.equal(panel.pending.size, 0);
  panel.refresh(cx, true);
  await settle();
  assert.deepEqual(calls[1], ["python3", "/demo", ["", "src", "src/lib"]]);
});

test("file names are published before Git finishes checking a nested checkout", async () => {
  let release;
  const git = new Promise(resolve => { release = resolve; });
  let paints = 0;
  const { panel, visit, cx, settle } = explorer(async (cmd, args) => {
    if (cmd !== "git") return result([["", [["pkg", "g"], ["file", "f"]]]]);
    return args.includes("--show-prefix") ? git : { code: 1 };
  });
  cx.notify = () => { if (panel.entry("file")) paints++; };
  visit("/demo");
  await cx.sleep(0);
  assert.ok(paints > 0);
  assert.equal(panel.entry("pkg").repo, undefined);
  release({ code: 0, stdout: "/demo/pkg\n\n" });
  await settle();
  assert.equal(panel.entry("pkg").repo, "/demo/pkg");
});

test("an older batch cannot undo a rename or populate a different project's cache", async () => {
  const waiting = [];
  const { panel, visit, cx, settle } = explorer(async cmd => cmd === "git" ? { code: 1 }
    : new Promise(resolve => waiting.push(resolve)));
  visit("/demo");
  await cx.sleep(0);
  panel.refresh(cx, true);
  waiting.shift()(result([["", [["old", "d"]]]], [["old", [["stale", "f"]]]]));
  await cx.sleep(0);
  assert.equal(panel.entry("old"), undefined);
  assert.equal(panel.context.cache.size, 0);
  visit("/other");
  await cx.sleep(0);
  waiting.shift()(result([["", [["after-rename", "d"]]]], [["after-rename", []]]));
  waiting.shift()(result([["", [["fresh", "d"]]]], [["fresh", []]]));
  await settle();
  assert.equal(panel.entry("fresh").dir, true);
  assert.deepEqual([...panel.context.cache.keys()], ["fresh"]);
});

test("a folded branch stays closed if a previous read finishes late", async () => {
  let finish;
  const { panel, visit, cx, settle } = explorer(async (cmd, args) => {
    if (cmd === "git") return { code: 1 };
    if (args.at(-1) === '[""]') return result([["", [["src", "d"]]]]);
    return new Promise(resolve => { finish = resolve; });
  });
  visit("/demo");
  await settle();
  panel.toggle("src", cx);
  panel.toggle("src", cx);
  await cx.sleep(0);
  finish(result([["src", [["file", "f"]]]]));
  await settle();
  assert.equal(panel.entries.has("src"), false);
  assert.equal(panel.pending.size, 0);
});

test("missing Python falls back to single directory reads, and remote roots never try local Python", async () => {
  let attempts = 0;
  const { panel, visit, cx, settle } = explorer(async cmd => {
    if (cmd === "git") return { code: 1 };
    attempts++;
    throw Error("program not found");
  });
  const calls = [];
  panel.listFolder = async (path, on) => {
    calls.push([path, on]);
    return [{ name: "src", dir: true }];
  };
  visit("/demo");
  await settle();
  panel.toggle("src", cx);
  await settle();
  assert.equal(attempts, 1);
  assert.deepEqual(calls, [["/demo", null], ["/demo/src", null]]);
  const remote = explorer(async cmd => {
    if (cmd !== "git") attempts++;
    return { code: 1 };
  }, { spaces: () => [{ active: true, machine: "server", folder: "/remote" }] });
  remote.panel.listFolder = panel.listFolder;
  remote.visit("/remote");
  await remote.settle();
  assert.deepEqual(calls.at(-1), ["/remote", "server"]);
  assert.equal(attempts, 1);
});

test("the fallback tree excludes both files and directories and keeps raw drop checks intact", async () => {
  const raw = [{ name: "__pycache__", dir: true }, { name: "src", dir: true },
    ...Array.from({ length: 499 }, (_, i) => ({ name: String(i), dir: false }))];
  const { panel, visit, cx, settle } = explorer(async cmd => {
    if (cmd === "powershell") return { code: 0, stdout: JSON.stringify(raw) };
    return { code: 1 };
  }, { settings: () => ({}) });
  visit("C:/demo");
  await settle();
  assert.equal(panel.entry("__pycache__"), undefined);
  assert.equal(panel.entries.get("").length, 500);
  assert.equal(panel.limited, false);
  assert.equal((await panel.listFolder("C:/demo", null))[0].name, "__pycache__");
  raw.splice(0, raw.length, { name: "__pycache__", dir: false }, { name: "output", dir: true });
  panel.toggle("src", cx);
  await settle();
  assert.equal(panel.entry("src/__pycache__"), undefined);
  assert.equal(panel.entry("src/output").dir, true);
});

test("exclusions do not consume the visible entry budget when Python is unavailable", async () => {
  const { panel, visit, settle } = explorer(async () => ({ code: 1 }), {
    shared: () => ({ "**/*.tmp": true }),
  });
  const rows = Array.from({ length: 600 }, (_, i) => ({ name: i + ".tmp", dir: false }));
  rows.push({ name: "source.txt", dir: false });
  panel.listFolder = async (_path, _on, limit) => rows.slice(0, limit);
  visit("/demo");
  await settle();
  assert.deepEqual(panel.entries.get("").map(e => e.name), ["source.txt"]);
  assert.equal(panel.limited, false);
});

test("saving new rules clears cached names, stops the old reader and respects the master switch", async () => {
  let enabled = true, map = {}, stopped = 0;
  const { panel, visit, cx, settle } = explorer(async (cmd, args) => {
    if (cmd === "git") return { code: 1 };
    const { patterns } = JSON.parse(args[args.indexOf("--exclude") + 1]);
    return patterns.includes("**/build") ? result([["", [["file", "f"]]]])
      : result([["", [["file", "f"], ["build", "d"]]]], [["build", [["output", "f"]]]]);
  }, { shared: key => key === "files.excludeEnabled" ? enabled : map });
  visit("/demo");
  await settle();
  panel.toggle("build", cx);
  assert.ok(panel.entry("build/output"));
  panel.worker = { stop() { stopped++; }, read() { return null; } };
  map = { "**/build": true };
  assert.equal(panel.syncExcludes(cx), true);
  assert.equal(panel.entry("build"), undefined);
  assert.equal(panel.context.cache.size, 0);
  assert.equal(panel.folders.has("build"), false);
  await settle();
  assert.equal(panel.syncExcludes(cx), false);
  enabled = false;
  panel.syncExcludes(cx);
  await settle();
  assert.ok(panel.entry("build"));
  assert.equal(stopped, 2);
  enabled = true;
  panel.syncExcludes(cx);
  await settle();
  assert.equal(panel.entry("build"), undefined);
});

test("creating or renaming a folder to __pycache__ never flashes it in Files", async () => {
  const { panel, visit, settle } = explorer(async cmd => cmd === "git" ? { code: 1 }
    : result([["", [["src", "d"]]]]));
  visit("/demo");
  await settle();
  panel.made("__pycache__", true);
  assert.equal(panel.entry("__pycache__"), undefined);
  panel.folders.add("src");
  panel.moved("src", "__pycache__");
  assert.equal(panel.entries.get("").length, 0);
  assert.equal(panel.folders.size, 0);
  panel.made("__pycache__.txt", false);
  assert.equal(panel.entry("__pycache__.txt").dir, false);
});

test("a file system change invalidates look-ahead even when the next Git scan is delayed", async () => {
  let changed = false;
  const { panel, visit, cx, settle } = explorer(async cmd => {
    if (cmd === "git") return { code: 1 };
    if (changed) return result([["src", [["new", "f"]]]]);
    return result([["", [["src", "d"]]]], [["src", [["old", "f"]]]]);
  }, {
    watchFolder: () => {
      if (changed) throw Error("end test watch");
      changed = true;
      return Promise.resolve(["src/new"]);
    },
  });
  visit("/demo");
  await settle();
  assert.ok(panel.context.cache.has("src"));
  panel.context.watchAt = Infinity;
  delete panel.watchRoot;
  panel.watchRoot("/demo", panel.context, cx);
  await settle();
  panel.toggle("src", cx);
  assert.equal(panel.entry("src/old"), undefined);
  await settle();
  assert.equal(panel.entry("src/new").dir, false);
});

test("reopening a large folder uses its cached names and preserves the display limit", async () => {
  let reads = 0;
  const { panel, visit, cx, settle } = explorer(async (cmd, args) => {
    if (cmd === "git") return { code: 1 };
    if (args.at(-1) === '[""]') return result([["", [["large", "d"]]]]);
    reads++;
    return result([["large", Array.from({ length: 501 }, (_, i) => [String(i), "f"])]]);
  });
  visit("/demo");
  await settle();
  panel.toggle("large", cx);
  await settle();
  panel.toggle("large", cx);
  panel.toggle("large", cx);
  assert.equal(panel.entries.get("large").length, 500);
  assert.ok(panel.limited);
  await settle();
  assert.equal(reads, 1);
});
