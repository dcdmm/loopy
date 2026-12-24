import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom, view } from "./mod-view.mjs";
import * as search from "../mods/project-search/search.js";

const src = name => new URL("../mods/" + name + ".js", import.meta.url);
const json = name => JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8"));
const table = json("mods/better-icons/icons.json");
const icons = functionsFrom(src("file-explorer/file-icons"), {}, ["fileIcon", "isLight"]);
const wsl = { window: () => ({ platform: "windows" }), settings: () => ({ wsl: "Ubuntu-22.04" }) };

test("Loopy replaces built-in Changes with Git, keeps Search connected and leaves global keys alone", () => {
  const byID = new Map();
  function walk(node) {
    assert.ok(!byID.has(node.id), node.id);
    byID.set(node.id, node);
    for (const child of node.children ?? []) walk(child);
  }
  walk(json("layouts/loopy.json"));
  assert.equal(byID.get("files").content.mod, "file-explorer");
  assert.deepEqual([...byID.values()].filter(n => n.content?.mod === "loopy-usage").map(n => n.id), ["usage"]);
  assert.ok(!byID.has("changes") && !byID.has("git-tools"));
  assert.deepEqual(byID.get("git").content, { mod: "git-diff", props: { scm: true, bare: true } });
  assert.deepEqual(byID.get("tabs").content, { mod: "git-diff", props: { tabs: true } });
  const { tools } = functionsFrom(src("loopy-projects/activity"), {}, ["tools"]);
  assert.deepEqual(Array.from(tools, button => button.id), ["projects", "sessions", "files", "search", "git"]);
  assert.deepEqual(byID.get("panel-body").children.map(n => n.id), Array.from(tools, button => button.id));
  assert.ok(![...byID.values()].some(n => n.content?.mod === "changes"));
  assert.equal(byID.get("panel-body").active, "projects");
  const { show } = byID.get("search-keys").content.props;
  assert.equal(show.panel, "sidebar");
  const content = byID.get("sidebar-content");
  assert.ok(byID.get(show.panel).children.includes(content));
  assert.ok(content.children.includes(byID.get(show.stack)));
  const search = byID.get(show.stack).children.find(n => n.id === show.child);
  assert.equal(search.content.mod, "project-search");
  assert.deepEqual(search.content.props.back, { stack: "panel-body", child: "files" });
  const keys = json("keys.json");
  assert.equal(keys["layout:loopy"]["alt-shift-f"], "project-search.toggle");
  assert.equal(keys["layout:loopy"]["ctrl-shift-g"], "git-diff.source-control");
  assert.equal(keys["layout:loopy"]["alt-shift-z"], "file-explorer.undo");
  assert.equal(keys["mod:file-explorer"].delete, "file-explorer.delete");
  assert.ok(!keys.global && !keys.terminal);
});

test("tree draws the full-color folder, child and nested Git badge, and falls back without the pack", () => {
  const pictures = [];
  const element = new Proxy({}, { get: (_, key) => (...args) => {
    if (key === "when" && args[0]) args[1](element);
    return element;
  }});
  const ops = functionsFrom(src("file-explorer/ops"), {}, ["under", "within"]);
  const panel = view(src("file-explorer/main"), {
    ...icons, ops, h_flex: () => element, div: () => element,
    image(path) { pictures.push(path); return element; },
    svg(path) { if (!path.includes("chevron")) pictures.push(path); return element; },
  });
  Object.assign(panel, {
    root: "/repo/.github", tree: [], fileIcons: table, folders: new Set(["workflows"]),
    nestedGit: new Map(),
    entries: new Map([["", [{ name: "workflows", dir: true, repo: true }]],
      ["workflows", [{ name: "main.spec.ts" }, { name: "vercel.json" }]]]),
  });
  const git = { marks: {}, changed: {}, ignored: new Set(["/repo/.github/workflows"]) };
  panel.rows("", 0, [], {}, { git, light: true });
  assert.deepEqual(pictures, ["folder-gh-workflows-open", "git", "test-ts", "vercel_light"]
    .map(name => "mods/better-icons/icons/" + name + ".svg"));
  panel.fileIcons = null;
  pictures.length = 0;
  panel.rows("", 0, [], {}, { git });
  assert.deepEqual(pictures, ["mods/files/folder.svg", "mods/workspace-chrome/git-branch.svg",
    "mods/files/file.svg", "mods/files/file.svg"]);
});

test("Windows paths, WSL filenames and unknown names resolve to actual SVGs", () => {
  for (const [name, dir, wanted] of [
    ["C:\\demo\\.github\\workflows", true, "folder-gh-workflows"],
    ["\\\\server\\share\\package.json", false, "nodejs"],
    ["/home/work/literal\\package.json", false, "json"],
    ["__proto__", false, "file"], ["constructor", true, "folder"],
  ]) assert.equal(icons.fileIcon(table, name, { dir }), "mods/better-icons/icons/" + wanted + ".svg");
});

test("WSL desktop actions use a quoted host path and leave the VS Code CLI on Linux paths", async () => {
  const calls = [];
  const path = "/home/名字/it's a file.ts";
  const host = "\\\\wsl.localhost\\Ubuntu-22.04\\home\\名字\\it's a file.ts";
  let fail = false;
  const external = functionsFrom(src("file-explorer/external-apps"), {
    ...wsl, appHome: () => "C:/app", readTextFile: async () => null,
    config: () => [{ id: "vscode", targets: ["file"], launch: { windows: [{ command: "code", args: ["{path}"] }] } }],
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "wslpath") return { code: fail ? 1 : 0, stdout: host + "\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }
  }, ["open"]);
  const { perform } = functionsFrom(src("file-explorer/ops"), { ...wsl, external }, ["perform"]);
  for (const app of ["default", "reveal"]) {
    const result = await perform({ op: "open", app, path });
    assert.equal(result.error, undefined);
    assert.deepEqual(calls.at(-2), ["wslpath", "-w", path]);
    assert.ok(calls.at(-1).at(-1).includes(host.replace("'", "''")));
  }
  await external.open("vscode", { path });
  assert.deepEqual(calls.at(-1), ["code", path]);
  fail = true;
  assert.match((await external.open("default", { path })).error, /Windows path/);
  assert.equal(calls.at(-1)[0], "wslpath");
});

test("WSL file operations and ripgrep handle spaces, quotes, Chinese text and conflicts",
  { skip: process.platform !== "linux" }, async t => {
    const root = mkdtempSync(join(tmpdir(), "loopy test "));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sh = async (args, options) => {
      const { status: code, stdout, stderr } = spawnSync("sh", Array.from(args), {
        encoding: "utf8", cwd: options?.cwd ?? root, env: { ...process.env, TMPDIR: root },
      });
      return { code, stdout, stderr };
    };
    const { perform, canTrash } = functionsFrom(src("file-explorer/ops"), { ...wsl, sh }, ["perform", "canTrash"]);
    const ops = functionsFrom(src("project-search/ops"), { search, sh, needsGit: () => false }, ["find", "token"]);
    const name = "项目 it's [1].ts";
    assert.equal(canTrash(null), true);
    assert.equal(canTrash("remote"), false);
    assert.equal((await perform({ op: "make", root, to: "src", dir: true })).error, undefined);
    assert.equal((await perform({ op: "make", root, to: name })).error, undefined);
    writeFileSync(join(root, name), "查找中文\n");
    const moved = "src/" + name;
    assert.equal((await perform({ op: "move", root, from: name, to: moved })).error, undefined);
    const copy = await perform({ op: "copy", root, from: moved });
    assert.equal(copy.name, "项目 it's [1] copy.ts");
    assert.match((await perform({ op: "move", root, from: moved, to: "src/" + copy.name })).error, /already exists/);
    const result = await ops.find(root, null, { query: "中文" }, null, ops.token());
    assert.equal(result.error, undefined);
    assert.equal(result.count, 2);
    assert.equal(result.capped, false);
    assert.equal(result.files[0].matches[0].start, 2);
    assert.equal((await perform({ op: "move", root, from: moved, to: name })).error, undefined);
    assert.equal(readFileSync(join(root, name), "utf8"), "查找中文\n");
  });
