import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "./mod-view.mjs";

const src = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
function load(exec) {
  const { windowsDelete } = functionsFrom(src("windows-delete"), {}, ["windowsDelete"]);
  return functionsFrom(src("ops"), {
    settings: () => ({}), window: () => ({ platform: "windows" }), windowsDelete, exec,
  }, ["prepareDelete", "perform"]);
}
const request = (root, ...paths) => ({ op: "delete", root, paths, dirs: paths.map(() => false) });

test("native Windows refuses ambiguous permanent deletion paths and unchecked requests", async () => {
  let calls = 0;
  const ops = load(() => { calls++; });
  const r = request("C:/project", "file");
  assert.ok((await ops.perform(r)).error);
  assert.ok((await ops.perform({ ...r, stamps: ["file:1:2:3:4:5"], dirs: [true] })).error);
  for (const root of ["/", "//server/share", "//?/UNC/server/share", "C:", "C:/../escape", "Z:/a./b", "C:relative", "C:/$Recycle.Bin"])
    await assert.rejects(ops.prepareDelete(request(root, "name")));
  for (const name of ["", ".", "../escape", "a/../b", "\\absolute", "x\\..\\b", "C:/other", "a:b", "*", "NUL.txt", "COM1", "x. ", "name.", "a\nfile"])
    await assert.rejects(ops.prepareDelete(request("C:/root", name)));
  assert.equal(calls, 0);
});

test("Windows verifies every selected entry and uses exact literal paths", async () => {
  const calls = [];
  const ops = load((name, args, opts) => {
    calls.push({ name, script: args.at(-1), timeout: opts.timeout });
    return { code: 0, stdout: "file:1:2:3:4:5\r\ndirectory:1:3:0:10:12\r\n", stderr: "" };
  });
  const r = request("C:\\Work 中\\", "it's [1].txt", "sub/folder");
  r.dirs[1] = true;
  const checked = await ops.prepareDelete(r);
  assert.equal((await ops.perform(checked)).error, undefined);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].script.includes("'C:\\Work 中\\it''s [1].txt'"));
  assert.ok(calls[0].script.includes("'C:\\Work 中\\sub\\folder'"));
  assert.ok(!calls[0].script.includes(", $true)"));
  assert.ok(calls[1].script.includes(", $true)"));
  assert.equal(calls[1].timeout, 600000);
});

const native = { skip: process.platform !== "win32" && "Windows only" };
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "loopy-delete-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ops = load((name, args) => {
    const r = spawnSync(name, args, { cwd: root, encoding: "utf8", timeout: 30000 });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  });
  return { root, ops };
}

test("native Windows deletes an approved file and folder without expanding metacharacters", native, async t => {
  const { root, ops } = sandbox(t);
  const file = "it's 中文 $x [1].txt", dir = "folder";
  writeFileSync(join(root, file), "file");
  mkdirSync(join(root, dir));
  writeFileSync(join(root, dir, "child"), "data");
  writeFileSync(join(root, "keep"), "keep");
  const r = request(root, file, dir);
  r.dirs[1] = true;
  const result = await ops.perform(await ops.prepareDelete(r));
  assert.equal(result.error, undefined);
  assert.ok(!existsSync(join(root, file)) && !existsSync(join(root, dir)));
  assert.equal(readFileSync(join(root, "keep"), "utf8"), "keep");
});

test("native Windows preflights replacements and nested junctions before deleting any item", native, async t => {
  const { root, ops } = sandbox(t);
  writeFileSync(join(root, "first"), "first");
  writeFileSync(join(root, "file"), "old");
  const checked = await ops.prepareDelete(request(root, "first", "file"));
  renameSync(join(root, "file"), join(root, "saved"));
  writeFileSync(join(root, "file"), "new");
  assert.ok((await ops.perform(checked)).error);
  assert.equal(readFileSync(join(root, "file"), "utf8"), "new");
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "target"));
  writeFileSync(join(root, "target", "child"), "keep");
  symlinkSync(join(root, "target"), join(root, "src", "link"), "junction");
  const r = request(root, "first", "src");
  r.dirs[1] = true;
  assert.ok((await ops.perform(await ops.prepareDelete(r))).error);
  await assert.rejects(ops.prepareDelete(request(root, "src/link/child")));
  assert.equal(readFileSync(join(root, "target", "child"), "utf8"), "keep");
  assert.equal(readFileSync(join(root, "first"), "utf8"), "first");
});
