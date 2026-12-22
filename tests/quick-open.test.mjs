import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom, events, view } from "./mod-view.mjs";
import * as files from "../mods/project-search/quick-files.js";
import * as diff from "../mods/file-editor/diff.js";

const moduleURL = name => new URL("../mods/project-search/" + name + ".js", import.meta.url);
const json = name => JSON.parse(readFileSync(new URL("../" + name + ".json", import.meta.url)));
const plain = value => JSON.parse(JSON.stringify(value));
const jump = host => functionsFrom(moduleURL("jump"), host, ["position", "openEditor"]);

test("Quick Open is scoped to Loopy with a palette entry and a file-only terminal handler", () => {
  const mod = json("mods/project-search/mod"), keys = json("keys");
  assert.deepEqual(json("layouts/loopy").link_handlers, ["project-search"]);
  assert.deepEqual(mod.link_handlers.map(rule => rule.kind), ["file"]);
  assert.ok(mod.palette.some(row => row.command === "project-search.quick-open"));
  assert.equal(keys["layout:loopy"]["ctrl-p"], "project-search.quick-open");
  assert.equal(keys["mod:file-editor > Input"]["ctrl-p"], "project-search.quick-open");
  assert.equal(keys["layout:loopy"]["alt-shift-f"], "project-search.toggle");
  assert.equal(keys.terminal, undefined);
});

test("file locations preserve spaces and distinguish Windows drives from one-based line and column", () => {
  const { parseLocation, relativePath } = files;
  assert.deepEqual(parseLocation("main.js:128"), { path: "main.js", line: 128, column: null });
  assert.deepEqual(parseLocation("C:\\Dev\\我的 app\\main.js:128:6"), { path: "C:/Dev/我的 app/main.js", line: 128, column: 6 });
  assert.deepEqual(parseLocation("./src/file.ts#L9-L12"), { path: "src/file.ts", line: 9, column: null });
  assert.deepEqual(parseLocation(":55"), { path: "", line: 55, column: null });
  assert.equal(parseLocation("C:/Dev").line, null);
  assert.equal(relativePath("c:/DEV/foo.ts", "C:/Dev"), "foo.ts");
  assert.equal(relativePath("C:/Dev/foo.ts", "/mnt/c/Dev", "Ubuntu"), "foo.ts");
  assert.equal(relativePath("//wsl.localhost/Ubuntu/home/我/a.ts", "/home/我", "Ubuntu"), "a.ts");
  assert.equal(relativePath("//wsl$/Debian/home/我/a.ts", "/home/我", "Ubuntu"), null);
  assert.equal(relativePath("/home/other/a.ts", "/home/o"), null);
  assert.equal(relativePath("/a.ts", "/"), "a.ts");
});

test("exact names beat fuzzy matches, recents break ties and paths support multiple fragments", async () => {
  const paths = ["main.js", "ui/main.jsx", "lib/main.js", "src/main.js", "src/quick-files.js", "src/中文 页面.ts"];
  const find = async q => files.matches(paths, q, ["src/main.js", "ui/main.jsx"], async () => true);
  assert.deepEqual((await find("")).slice(0, 2), ["src/main.js", "ui/main.jsx"]);
  assert.deepEqual((await find("MAIN.JS")).slice(0, 3), ["main.js", "src/main.js", "lib/main.js"]);
  assert.equal((await find("src mjs"))[0], "src/main.js");
  assert.equal((await find("QF"))[0], "src/quick-files.js");
  assert.equal((await find("中 页"))[0], "src/中文 页面.ts");
  assert.deepEqual(await find("other.ts"), []);
});

test("a large result list yields, rejects stale searches and keeps later exact matches", async () => {
  const many = Array.from({ length: 14000 }, (_, i) => "pkg/" + i + "/index.js");
  many.push("index.js");
  let pauses = 0;
  assert.equal(await files.matches(many, "index", [], async () => false), null);
  const result = await files.matches(many, "index.js", [], async () => { pauses++; return true; });
  assert.equal(result.length, 200);
  assert.equal(result[0], "index.js");
  assert.ok(pauses > 1);
});

test("batch cutoffs preserve complete rankings and recent bonuses after a partial scan", async () => {
  const paths = Array.from({ length: 12500 }, (_, i) => {
    const name = ["main.js", "Main-test.ts", "domain.txt", "my-app-index.ts", "页面.ts"][i % 5];
    return "main/part" + (12500 - i) + "/" + name;
  });
  const recent = paths.slice(-60).reverse();
  const pause = async () => true;
  assert.equal(await files.matches(paths, "main", recent, async () => false), null);
  for (const q of ["main", "m", "m-ai", "TS part", "页面", "MAIN.js", "main/part1"]) {
    const full = await files.matches(paths, q, recent, pause, paths.length);
    assert.deepEqual(await files.matches(paths, q, recent, pause), full.slice(0, 200));
    assert.deepEqual(await files.matches(paths, q, recent, pause, 1), full.slice(0, 1));
  }
  paths[0] = "Quick/FILE.txt";
  assert.deepEqual(await files.matches(paths, "file.txt", [], pause), [paths[0]]);
});

test("a later basename occurrence beats a path hit and a plain prefix beats a word boundary", async () => {
  const paths = ["main/lib.js", "main/pre-main.ts", "main/domain.ts", "main/MAIN.ts", "a/main", "main"];
  assert.deepEqual(await files.matches(paths, "main", [], async () => true), [
    "main", "a/main", "main/MAIN.ts", "main/pre-main.ts", "main/domain.ts", "main/lib.js",
  ]);
});

function host() {
  const actions = [], current = { tab: "a", pane: "shell" };
  const panes = [{ tab: "a", pane: "shell" }, { tab: "a", pane: "other" }, { tab: "b", pane: "elsewhere", mod: "file-editor" }];
  const invoke = (name, spec) => actions.push([name, plain(spec)]);
  const api = { focused: () => current, panes: () => panes, run: invoke, setShared: invoke };
  const route = jump(api);
  return { api: { ...api, ...route }, actions, current, panes };
}

test("Ctrl-click uses the clicked pane, reuses its tab's editor, and never opens a URL, directory or stale target", async () => {
  const { api, actions, panes, current } = host();
  const path = "/home/me/project/some file.ts", source = { tab: "a", pane: "other", machine: null };
  const calls = [];
  const { handleLink } = functionsFrom(moduleURL("link"), { ...api,
    sh: async args => { calls.push(args.at(-1)); return { code: args.at(-1) === path ? 0 : 1 }; },
  }, ["handleLink"]);
  const follow = link => handleLink({ link: { kind: "file", ...link }, source });
  assert.equal(await follow({ kind: "url", url: "https://example.com" }), "pass");
  assert.equal(await follow({ path: null, raw: "no/such/file.ts:33" }), "pass");
  assert.equal(await follow({ path: "/a.zip" }), "pass");
  assert.equal(await follow({ path: "/dir" }), "pass");
  assert.deepEqual(calls, ["/dir"]);
  assert.deepEqual(actions, []);
  assert.equal(await follow({ path, line: 15, column: 8 }), "handled");
  assert.deepEqual(actions[0][1].select, { line: 15, start: 7, end: 7 });
  assert.equal(actions[0][1].path, path);
  assert.deepEqual(actions[1], ["pane.split", { pane: "other", direction: "right", mod: "file-editor", props: { tab: "a" } }]);
  panes.push({ tab: "a", pane: "edit", mod: "file-editor" });
  assert.equal(await follow({ path }), "handled");
  assert.deepEqual(actions[3], ["pane.focus", { pane: "edit" }]);
  current.tab = "b";
  await follow({ path, line: 2 });
  assert.equal(actions.length, 4);
});

test("the real editor reveals the requested cursor position without changing text", () => {
  const editor = view(new URL("../mods/file-editor/main.js", import.meta.url), { diff });
  const { position } = jump({});
  const doc = { state: {}, text: "hello\n文件 abc\nend" };
  editor.bring = (d, range) => { assert.equal(doc, d); editor.range = plain(range); };
  editor.reveal(doc, position(2, 4), {});
  assert.deepEqual(editor.range, { start: 9, end: 9 });
  editor.reveal(doc, position(2, 80), {});
  assert.deepEqual(editor.range, { start: 12, end: 12 });
  assert.equal(position(null), null);
  assert.equal(doc.text, "hello\n文件 abc\nend");
});

test("typing and pressing Enter while indexing opens the exact file, not a recent partial match", async () => {
  const { api, actions } = host(), { cx, settle } = events(), callbacks = {}, closed = [];
  const input = { value: () => "main.js:128:6", on: (name, cb) => callbacks[name] = cb, focus() {} };
  const picker = view(moduleURL("quick-open"), {
    ...api, ...files, checking: () => true, settings: () => ({}), keys: () => [],
    InputState: { new: () => input }, VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    closeOverlay: id => closed.push(id),
  });
  picker.init({ overlay: "picker", quickOpen: { tab: "a", pane: "shell", on: null } }, { ...cx, bind_keys() {} });
  picker.root = "/project";
  picker.recent = picker.files = ["main.jsx"];
  callbacks.change({}, cx);
  callbacks.submit();
  await settle();
  assert.deepEqual(actions, []);
  picker.files = ["main.jsx", "src/main.js"];
  picker.loading = false;
  picker.filter(cx, true);
  await settle();
  assert.deepEqual(closed, ["picker"]);
  assert.equal(actions[0][0], "file-editor.open");
  assert.equal(actions[0][1].path, "/project/src/main.js");
  assert.deepEqual(actions[0][1].select, { line: 128, start: 5, end: 5 });
});

test("the picker remembers recent paths per environment and limits results to the current machine", async () => {
  let wsl = "Ubuntu", shown, modal;
  const { cx, settle } = events(), store = new Map();
  const { RecentFiles } = functionsFrom(moduleURL("quick-open"), {
    settings: () => ({ wsl }), shared: () => ({ a: shown }),
    focused: () => ({ tab: "a", pane: "p" }), openOverlay: spec => modal = spec,
    localStorage: { setItem: (k, v) => store.set(k, v), getItem: k => store.get(k) },
  }, ["RecentFiles"]);
  const recent = new RecentFiles();
  for (const on of [null, "other", null]) {
    shown = { path: "/home/app/index.js", on };
    recent.observe("a", cx);
  }
  await settle();
  new RecentFiles().open({ on: null, cwd: "/home/app" });
  assert.deepEqual(plain(modal.props.quickOpen.recent), ["/home/app/index.js"]);
  wsl = null;
  assert.equal(new RecentFiles().files.length, 0);
});

test("the live file lister works on a plain folder and Git with spaces, Unicode and ignored entries", async t => {
  const root = mkdtempSync(join(tmpdir(), "loopy quick files "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "源码"));
  writeFileSync(join(root, "源码", "hello world.ts"), "test\n");
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "dep.js"), "dependency");
  writeFileSync(join(root, ".gitignore"), "node_modules/\nignored.log\n");
  const exec = async (cmd, args, opts) => {
    const result = spawnSync(cmd, Array.from(args), {
      cwd: opts?.cwd ?? root, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
      windowsHide: process.platform === "win32",
    });
    if (result.error) throw result.error;
    return { code: result.status, stderr: result.stderr, stdout: result.stdout };
  };
  const { sh } = functionsFrom(moduleURL("sh"), { exec, settings: () => ({}),
    window: () => ({ platform: process.platform === "win32" ? "windows" : "linux" }) }, ["sh"]);
  const { listFiles } = functionsFrom(moduleURL("quick-open"), { sh }, ["listFiles"]);
  const read = async () => [...(await listFiles(root, null)).files].sort();
  assert.deepEqual(await read(), [".gitignore", "源码/hello world.ts"]);
  const { api, actions } = host();
  const { handleLink } = functionsFrom(moduleURL("link"), { ...api, sh }, ["handleLink"]);
  const source = { tab: "a", pane: "shell", machine: null };
  const path = join(root, "源码", "hello world.ts");
  assert.equal(await handleLink({ source, link: { kind: "file", path: root } }), "pass");
  assert.equal(await handleLink({ source, link: { kind: "file", path, line: 1, column: 3 } }), "handled");
  assert.equal(actions[0][1].path, path.replaceAll("\\", "/"));
  assert.deepEqual(actions[0][1].select, { line: 1, start: 2, end: 2 });
  assert.equal((await exec("git", ["init", "-q"], { cwd: root })).code, 0);
  writeFileSync(join(root, "ignored.log"), "hidden\n");
  assert.deepEqual(await read(), [".gitignore", "源码/hello world.ts"]);
});
