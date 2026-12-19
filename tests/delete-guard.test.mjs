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
function fixture(t, { wsl = "Ubuntu", run } = {}) {
  const root = mkdtempSync(join(tmpdir(), "loopy delete "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = p => join(root, p);
  const sh = async args => {
    const r = spawnSync("sh", args, { cwd: root, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const requests = [], closed = [];
  const ops = functionsFrom(source("ops"), {
    sh: run ? args => run(args, sh) : sh,
    window: () => ({ platform: "windows" }), settings: () => ({ wsl }),
    setShared: (key, r) => requests.push(plain(r)),
  }, ["base", "request", "canTrash", "prepareDelete", "perform"]);
  const { names } = functionsFrom(source("selection"), ops, ["names"]);
  const { deleteQuestion } = functionsFrom(source("confirm"), { ops, names }, ["deleteQuestion"]);
  function open(...items) {
    const confirm = deleteQuestion(root, null, items), { cx, settle } = events();
    const dialog = view(source("confirm"), {
      ops, names, props: () => ({ overlay: "delete", confirm: plain(confirm) }),
      closeOverlay: id => closed.push(id),
    });
    dialog.init({ ...cx, focus_handle: () => ({ focus() {} }) });
    return { dialog, settle };
  }
  return { path, ops, open, closed, requests };
}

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
    const { dialog, settle } = open(entry(name));
    await settle();
    assert.match(dialog.error, /verified/);
    dialog.yes();
    assert.equal(requests.length, 0);
  }
});

test("native Windows still uses the Recycle Bin and refuses a permanent delete request", async t => {
  let calls = 0;
  const { open, ops, requests } = fixture(t, { wsl: null, run: () => { calls++; } });
  assert.equal(ops.canTrash(null), true);
  const { dialog, settle } = open(entry("build"));
  await settle();
  dialog.yes();
  assert.equal(calls, 0);
  assert.equal(requests.length, 0);
});
