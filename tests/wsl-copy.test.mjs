import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "./mod-view.mjs";

const mod = new URL("../mods/file-explorer/wsl-copy.js", import.meta.url);
const load = sh => functionsFrom(mod, { sh }, ["copyInto"]).copyInto;
const linux = { skip: process.platform !== "linux" };

function sandbox(t, fakeCopy = "") {
  const root = mkdtempSync(join(tmpdir(), "loopy-copy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "目录 'src'"), dest = join(root, "目标 $dest");
  mkdirSync(src);
  mkdirSync(dest);
  const env = { ...process.env };
  if (fakeCopy) {
    writeFileSync(join(root, "cp"), "#!/bin/sh\n" + fakeCopy, { mode: 0o700 });
    env.PATH = root + ":" + env.PATH;
  }
  const copy = load((args, opts) => {
    assert.equal(opts.timeout, 600000);
    const { status, stderr, error } = spawnSync("sh", args, { env, cwd: root, encoding: "utf8", timeout: 5000 });
    if (status === null) throw error ?? Error("Copy timed out");
    return { code: status, stderr };
  });
  return { src, dest, copy };
}

test("WSL imports require unambiguous absolute paths before starting a shell", async () => {
  let calls = 0;
  const copy = load(() => { ++calls; throw Error("unavailable"); });
  for (const invalid of ["", "relative", "C:/x", "//server/file", "/a/..", "/./x", "/x\0y", null]) {
    assert.ok((await copy(invalid, "/dest")).error);
    assert.ok((await copy("/src", invalid)).error);
  }
  assert.ok((await copy("/", "/dest")).error);
  assert.equal(calls, 0);
  assert.equal((await copy("/src", "/dest")).error, "unavailable");
});

test("WSL imports preserve literal names, data and links without following them", linux, async t => {
  const { src, dest, copy } = sandbox(t);
  const name = "-中文 ' \" $(touch injected) [a] ";
  writeFileSync(join(src, name), "payload");
  symlinkSync("missing", join(src, "link"));
  assert.equal((await copy(join(src, name), dest)).name, name);
  assert.equal((await copy(src, dest)).name, "目录 'src'");
  assert.equal(readFileSync(join(dest, name), "utf8"), "payload");
  assert.equal(readFileSync(join(dest, "目录 'src'", name), "utf8"), "payload");
  assert.equal(readlinkSync(join(dest, "目录 'src'", "link")), "missing");
  assert.deepEqual(readdirSync(dest).sort(), [name, "目录 'src'"]);
});

test("WSL imports never replace existing files, directories or dangling links", linux, async t => {
  const { src, dest, copy } = sandbox(t);
  writeFileSync(join(dest, "a"), "other");
  mkdirSync(join(dest, "b"));
  symlinkSync("missing", join(dest, "c"));
  for (const name of ["a", "b", "c"]) {
    writeFileSync(join(src, name), "source");
    assert.match((await copy(join(src, name), dest)).error, /already exists/);
    assert.equal(readFileSync(join(src, name), "utf8"), "source");
  }
  assert.equal(readFileSync(join(dest, "a"), "utf8"), "other");
  assert.deepEqual(readdirSync(join(dest, "b")), []);
  assert.equal(readlinkSync(join(dest, "c")), "missing");
  assert.deepEqual(readdirSync(dest).sort(), ["a", "b", "c"]);
});

test("WSL imports reject a folder's descendants through links and reject FIFOs before copying", linux, async t => {
  const { src, dest, copy } = sandbox(t);
  mkdirSync(join(src, "inside"));
  symlinkSync(join(src, "inside"), join(dest, "alias"));
  for (const path of [src, join(src, "inside"), join(dest, "alias")])
    assert.match((await copy(src, path)).error, /itself/);
  assert.deepEqual(readdirSync(join(src, "inside")), []);
  assert.equal(spawnSync("mkfifo", [join(src, "pipe")]).status, 0);
  for (const path of [src, join(src, "pipe")])
    assert.match((await copy(path, dest)).error, /Special files/);
  assert.deepEqual(readdirSync(dest), ["alias"]);
});

test("WSL imports clean up partial copies without touching a concurrently created destination", linux, async t => {
  for (const finish of ["exit 1", "exit 0"]) {
    const { src, dest, copy } = sandbox(t, `
      /bin/cp "$@" || exit 1
      printf concurrent > ./file
      ${finish}
    `);
    writeFileSync(join(src, "file"), "source");
    assert.ok((await copy(join(src, "file"), dest)).error);
    assert.equal(readFileSync(join(src, "file"), "utf8"), "source");
    assert.equal(readFileSync(join(dest, "file"), "utf8"), "concurrent");
    assert.deepEqual(readdirSync(dest), ["file"]);
  }
});

test("WSL cleanup never follows a replacement temporary folder", linux, async t => {
  const { src, dest, copy } = sandbox(t, `
    /bin/cp "$@" || exit 1
    for stage in ./.loopy-copy.*; do
      mv "$stage" ./original || exit 1
      mkdir "$stage" || exit 1
      printf untouched > "$stage/item"
    done
    exit 1
  `);
  writeFileSync(join(src, "file"), "source");
  assert.ok((await copy(join(src, "file"), dest)).error);
  const replacement = readdirSync(dest).find(name => name.startsWith(".loopy-copy."));
  assert.equal(readFileSync(join(dest, replacement, "item"), "utf8"), "untouched");
  assert.deepEqual(readdirSync(join(dest, "original")), []);
  assert.equal(readFileSync(join(src, "file"), "utf8"), "source");
});
