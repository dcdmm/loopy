import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "./mod-view.mjs";

const src = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const native = process.platform === "win32";

function host(wsl, shell) {
  const calls = [];
  const context = { window: () => ({ platform: "windows" }), settings: () => ({ wsl }) };
  const sh = (args, opts) => {
    calls.push(args);
    return shell?.(args, opts) ?? { code: 0, stdout: "0\n".repeat(args.length - 4) };
  };
  const { copyManyInto } = functionsFrom(src("wsl-copy"), { sh }, ["copyManyInto"]);
  const { addBatch } = functionsFrom(src("ops"), { ...context, copyManyInto }, ["addBatch"]);
  const root = wsl ? "/work" : "C:/work";
  const copy = (paths, current = () => true, request = {}) => addBatch({ root, to: "", ...request }, paths, current);
  return { calls, copy };
}

test("multiple imports share one shell per bounded group, with paths passed as arguments", async () => {
  for (const wsl of [true, false]) {
    const h = host(wsl);
    const root = wsl ? "/src/" : "D:\\src\\";
    const paths = Array.from({ length: 10 }, (_, i) => root + "a ' " + i + ".png");
    const result = await h.copy(paths);
    assert.deepEqual(Array.from(result, item => item.name), paths.map(path => path.slice(root.length)));
    assert.equal(h.calls.length, 1);
    assert.ok(!h.calls[0][1].includes("a ' 1.png"));
    assert.equal(h.calls[0].length, 14);
    assert.equal(h.calls[0][3], wsl ? "/work" : "C:/work");
    assert.equal(h.calls[0][4], wsl ? paths[0] : "D:/src/a ' 0.png");
  }
});

test("invalid destinations, remote selections and ambiguous requests cannot write", async () => {
  for (const wsl of [true, false]) {
    const h = host(wsl), source = wsl ? "/src/file" : "D:/src/file";
    for (const request of [{ root: "relative" }, { on: "ssh" }, { to: "../outside" }, { to: "/tmp" }]) {
      assert.ok((await h.copy([source, source], undefined, request)).every(x => x.error));
    }
    for (const bad of ["relative", source + "\0", source + "/..", source + "/"])
      assert.ok((await h.copy([source, bad])).every(x => x.error));
    assert.equal(h.calls.length, 0);
  }
});

test("large imports bound argument length and stop between chunks after a project switch", async () => {
  const h = host(false);
  const long = "C:/" + "name/".repeat(600);
  const paths = Array.from({ length: 30 }, (_, i) => long + i);
  const result = await h.copy(paths);
  assert.equal(result.length, paths.length);
  assert.ok(h.calls.length > 1);
  assert.ok(h.calls.every(args => args.join(" ").length < 16000));
  const guest = host(true);
  const stopped = await guest.copy(Array.from({ length: 40 }, (_, i) => "/src/" + i), () => !guest.calls.length);
  assert.equal(stopped.length, 16);
  assert.equal(guest.calls.length, 1);
  assert.ok(!(await guest.copy(["/src/a", "/src/b"], () => false)).length);
  assert.equal(guest.calls.length, 1);
});

test("truncated, malformed or lost replies are never retried", async () => {
  for (const stdout of ["0\n", "0\n0", "0\n?\n", "0\n0\n0\n", null]) {
    const h = host(true, () => {
      if (stdout === null) throw Error("interrupted");
      return { code: 0, stdout };
    });
    assert.ok((await h.copy(["/src/a", "/src/b"])).every(x => /verified/.test(x.error)));
    assert.equal(h.calls.length, 1);
  }
});

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "loopy-batch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source 'src'"), dest = join(root, "target $x");
  mkdirSync(source);
  mkdirSync(dest);
  const exec = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 10000, windowsHide: true });
    if (result.status === null) throw result.error ?? Error("Copy timed out");
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const { sh } = functionsFrom(src("sh"), {
    exec, window: () => ({ platform: "windows" }), settings: () => ({ wsl: native ? null : "Ubuntu" }),
  }, ["sh"]);
  const h = host(!native, sh);
  return { ...h, root, source, dest };
}

test("native Git Bash and WSL preserve successful, conflicting and missing items in one batch",
  { skip: !native && process.platform !== "linux" }, async t => {
    const h = sandbox(t), { source, dest } = h;
    const name = "-张 ’ $x $(a) [1].png";
    mkdirSync(join(source, "sub"));
    writeFileSync(join(source, "sub", "child"), "child");
    writeFileSync(join(source, name), "image");
    writeFileSync(join(source, "existing"), "file");
    writeFileSync(join(dest, "existing"), "original");
    const paths = [name, "missing", "existing", "sub", name].map(path => join(source, path));
    const result = await h.copy(paths, undefined, { root: h.root, to: "target $x" });
    assert.equal(h.calls.length, 1);
    assert.equal(result[0].name, name, JSON.stringify(result));
    assert.match(result[1].error, /no longer/);
    assert.match(result[2].error, /already exists/);
    assert.equal(result[3].name, "sub");
    assert.match(result[4].error, /already exists/);
    assert.deepEqual(readdirSync(dest).sort(), [name, "existing", "sub"].sort());
    assert.equal(readFileSync(join(dest, name), "utf8"), "image");
    assert.equal(readFileSync(join(dest, "existing"), "utf8"), "original");
    assert.equal(readFileSync(join(dest, "sub", "child"), "utf8"), "child");
  });

test("WSL batches reject aliases of a parent and special files, preserve symlinks and clean stages",
  { skip: process.platform !== "linux" }, async t => {
    const { source, dest, copy } = sandbox(t);
    const nested = join(dest, "nested");
    mkdirSync(nested);
    symlinkSync(nested, join(source, "alias"));
    symlinkSync("absent", join(source, "link"));
    symlinkSync("keep", join(nested, "existing"));
    writeFileSync(join(source, "existing"), "file");
    writeFileSync(join(source, "one\ntwo"), "multiline");
    const fifo = join(source, "pipe");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const paths = [dest, fifo, join(source, "existing"), join(source, "link"), join(source, "one\ntwo")];
    const result = await copy(paths, undefined, { root: join(source, "alias") });
    assert.match(result[0].error, /itself/);
    assert.match(result[1].error, /Special files/);
    assert.match(result[2].error, /already exists/);
    assert.equal(result[3].name, "link");
    assert.equal(result[4].name, "one\ntwo");
    assert.equal(readlinkSync(join(nested, "link")), "absent");
    assert.equal(readlinkSync(join(nested, "existing")), "keep");
    assert.deepEqual(readdirSync(nested).sort(), ["existing", "link", "one\ntwo"]);
  });
