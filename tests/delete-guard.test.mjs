// Real sh/stat/rm on disposable Linux files, with the dialog and panel host boundary
// represented by the same serialized request used by Herdr.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events, functionsFrom, view } from "./mod-view.mjs";

const unix = { skip: process.platform === "win32" && "Unix shell required" };
const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const plain = value => JSON.parse(JSON.stringify(value));
const entry = (path, dir = false) => ({ path, dir });
function fixture(t, { wsl = "Ubuntu", run, window = () => ({ platform: "windows" }) } = {}) {
  const root = mkdtempSync(join(tmpdir(), "loopy delete "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = p => join(root, p);
  const sh = async args => {
    const r = spawnSync("sh", args, { cwd: root, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const requests = [], closed = [];
  const { windowsDelete } = functionsFrom(source("windows-delete"), {}, ["windowsDelete"]);
  const ops = functionsFrom(source("ops"), {
    windowsDelete,
    sh: run ? args => run(args, sh) : sh,
    window, settings: () => ({ wsl }),
    setShared: (key, r) => requests.push(plain(r)),
  }, ["base", "request", "canTrash", "prepareDelete", "perform"]);
  const { names } = functionsFrom(source("selection"), ops, ["names"]);
  const { deleteQuestion } = functionsFrom(source("confirm"), { ops, names }, ["deleteQuestion"]);
  function open(...items) {
    const confirm = deleteQuestion(root, null, items), { cx, settle } = events();
    let frame;
    function element() {
      let id;
      const el = new Proxy({}, { get: (_, method) => (value, next) => {
        if (method === "id") id = value;
        if (method === "when" && value) next(el);
        if (id?.startsWith("yes") && ["bg", "border_color", "text_color", "opacity"].includes(method))
          frame.deleteStyle[method] = value;
        if (method === "child" && typeof value === "string") frame.text.push(value);
        if (method === "disabled" && value) frame.disabled.push(id);
        if (method === "on_click") frame.click[id] = value;
        if (method === "on_key_down") frame.key = (key, is_held) => value({ key, is_held }, { stop_propagation() {} });
        return el;
      } });
      return el;
    }
    const dialog = view(source("confirm"), {
      ops, names, props: () => ({ overlay: "delete", confirm: plain(confirm) }),
      h_flex: element, v_flex: element, div: element, window, formatShortcut: () => "Esc",
      theme: () => ({ ansi1: "red", background: "dark", raised: "gray", muted: "muted" }),
      closeOverlay: id => closed.push(id),
    });
    dialog.init({ ...cx, focus_handle: () => ({ focus() {} }) });
    return { dialog, settle, render() { frame = { text: [], click: {}, disabled: [], deleteStyle: {} }; dialog.render(); return frame; } };
  }
  return { path, ops, open, closed, requests };
}

test("the first dialog waits for a window before selecting a local verifier", unix, async t => {
  let platform = null, calls = 0;
  const { open, path, ops } = fixture(t, {
    window: () => platform,
    run: (args, sh) => { calls++; return sh(args); },
  });
  writeFileSync(path("test"), "keep");
  const { dialog, settle, render } = open(entry("test"));
  assert.deepEqual(render().disabled, ["yes-disabled"]);
  await assert.rejects(ops.prepareDelete(dialog.dialog.confirm.request));
  assert.equal(calls, 0);
  platform = { platform: "windows" };
  await settle();
  assert.equal(calls, 1);
  assert.deepEqual(render().disabled, []);
});

test("the first frame shows the whole question but only a verified frame can confirm", unix, async t => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const { open, path, requests } = fixture(t, { run: async (args, sh) => { await wait; return sh(args); } });
  writeFileSync(path("build"), "example");
  const { render, settle } = open(entry("build"));
  const pending = render();
  assert.ok(pending.text.includes("Delete “build” permanently?"));
  assert.ok(pending.text.some(s => s.includes("can't be undone")));
  assert.deepEqual(pending.text.slice(-2), ["Cancel", "Delete Permanently"]);
  assert.deepEqual(pending.deleteStyle, { bg: "red", border_color: "red", text_color: "dark" });
  assert.deepEqual(pending.disabled, ["yes-disabled"]);
  assert.deepEqual(Object.keys(pending.click), ["no"]);
  pending.key("enter");
  // An Enter delivered from the disabled frame cannot approve the replacement.
  writeFileSync(path("replacement"), "changed");
  renameSync(path("replacement"), path("build"));
  release();
  await settle();
  pending.key("enter");
  const ready = render();
  assert.deepEqual(ready.text, pending.text);
  assert.deepEqual(ready.deleteStyle, pending.deleteStyle);
  assert.deepEqual(ready.disabled, []);
  ready.key("enter", true);
  assert.equal(requests.length, 0);
  ready.click.yes();
  ready.key("enter");
  assert.equal(requests.length, 1);
});

test("a mixed selection shows its names and recursive deletion warning before verification", unix, async t => {
  const { open, path, requests, closed } = fixture(t);
  mkdirSync(path("文件夹"));
  writeFileSync(path("note.txt"), "keep");
  const { render, settle } = open(entry("文件夹", true), entry("note.txt"));
  const pending = render();
  assert.ok(pending.text.includes("Delete 2 items permanently?"));
  assert.ok(pending.text.some(s => s.includes("文件夹") && s.includes("note.txt") && s.includes("everything in them")));
  assert.deepEqual(pending.text.slice(-2), ["Cancel", "Delete Permanently"]);
  assert.deepEqual(Object.keys(pending.click), ["no"]);
  pending.key("escape");
  await settle();
  assert.deepEqual(closed, ["delete"]);
  assert.equal(render().click.yes, undefined);
  assert.equal(requests.length, 0);
});

test("cancelling a pending check discards its result; stale handlers cannot confirm a later dialog", unix, async t => {
  const { open, path, requests, closed } = fixture(t);
  writeFileSync(path("build"), "example");
  const first = open(entry("build"));
  const pending = first.render();
  pending.click.no();
  await first.settle();
  pending.key("enter");
  assert.equal(first.render().click.yes, undefined);
  const second = open(entry("build"));
  await second.settle();
  const ready = second.render();
  ready.key("escape");
  ready.click.yes();
  ready.key("enter");
  assert.deepEqual(closed, ["delete", "delete"]);
  assert.equal(requests.length, 0);
});

test("confirming a file after another process replaced it with a directory keeps the entire selection", unix, async t => {
  const { open, path, ops, requests, closed } = fixture(t);
  writeFileSync(path("other"), "keep");
  writeFileSync(path("build"), "old");
  const { dialog, settle } = open(entry("other"), entry("build"));
  dialog.yes();
  assert.equal(requests.length, 0, "Enter cannot approve an unchecked selection");
  await settle();
  unlinkSync(path("build"));
  mkdirSync(path("build"));
  writeFileSync(path("build/new.txt"), "new");
  dialog.yes();
  dialog.yes();
  assert.deepEqual(closed, ["delete"]);
  assert.equal(requests.length, 1);
  assert.match((await ops.perform(requests[0])).error, /selection changed/);
  assert.equal(readFileSync(path("build/new.txt"), "utf8"), "new");
  assert.equal(readFileSync(path("other"), "utf8"), "keep");
});

for (const mode of ["rename over", "unlink and recreate", "edit in place"]) {
  test("the original confirmation is stale after " + mode, unix, async t => {
    const { open, path, ops, requests } = fixture(t);
    writeFileSync(path("build"), "old");
    const { dialog, settle } = open(entry("build"));
    await settle();
    if (mode === "rename over") {
      writeFileSync(path("temp"), "new");
      renameSync(path("temp"), path("build"));
    } else {
      if (mode === "unlink and recreate") unlinkSync(path("build"));
      writeFileSync(path("build"), "new");
    }
    dialog.yes();
    assert.match((await ops.perform(requests[0])).error, /selection changed/);
    assert.equal(readFileSync(path("build"), "utf8"), "new");
  });
}

test("a fresh WSL confirmation handles real directories, unusual names and links without following links", unix, async t => {
  const { open, path, ops, requests } = fixture(t);
  const name = "-a 中\n'$(x)";
  mkdirSync(path("folder"));
  writeFileSync(path("folder/inside"), "");
  writeFileSync(path(name), "");
  mkdirSync(path("target"));
  writeFileSync(path("target/kept"), "");
  symlinkSync(path("target"), path("link"));
  symlinkSync(path("missing"), path("broken"));
  const { dialog, settle } = open(entry("folder", true), entry(name), entry("link", true), entry("broken"));
  await settle();
  dialog.yes();
  assert.deepEqual(plain(await ops.perform(requests[0])), {});
  assert.equal(existsSync(path("target/kept")), true);
  for (const p of ["folder", name, "link"]) assert.equal(existsSync(path(p)), false);
  assert.throws(() => unlinkSync(path("broken")), { code: "ENOENT" });
});

test("files that change to directories even between stat and rm cannot be deleted recursively", unix, async t => {
  const { open, path, ops, requests } = fixture(t, {
    run: (args, sh) => {
      if (args[1].includes("preflight()")) args[1] = `rm() {
        mv "$3" "$3.old" && mkdir "$3" && touch "$3/new.txt"
        command rm "$@"
      }
      ` + args[1];
      return sh(args);
    },
  });
  writeFileSync(path("build"), "");
  const { dialog, settle } = open(entry("build"));
  await settle();
  dialog.yes();
  assert.ok((await ops.perform(requests[0])).error);
  assert.ok(existsSync(path("build/new.txt")));
});

test("a stale tree row or a failed identity check never enables confirmation", unix, async t => {
  const { open, path, requests } = fixture(t);
  mkdirSync(path("build"));
  for (const name of ["build", "missing"]) {
    const { dialog, settle, render } = open(entry(name));
    await settle();
    assert.match(dialog.error, /verified/);
    const failed = render();
    assert.ok(failed.text.includes(dialog.error));
    assert.ok(failed.text.includes("Can't delete selection"));
    assert.equal(failed.deleteStyle.bg, "gray");
    assert.deepEqual(failed.disabled, ["yes-disabled"]);
    assert.deepEqual(Object.keys(failed.click), ["no"]);
    failed.key("enter");
    dialog.yes();
    assert.equal(requests.length, 0);
  }
});

test("native Windows keeps the Recycle Bin and refuses permanent deletion outside a local drive", async t => {
  let calls = 0;
  const { open, ops, requests } = fixture(t, { wsl: null, run: () => { calls++; } });
  assert.equal(ops.canTrash(null), true);
  const { dialog, settle } = open(entry("bad:stream"));
  await settle();
  assert.match(dialog.error, /local Windows drive/);
  dialog.yes();
  assert.equal(calls, 0);
  assert.equal(requests.length, 0);
});
