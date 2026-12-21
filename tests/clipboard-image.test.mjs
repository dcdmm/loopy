import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { functionsFrom } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const home = "\\\\?\\C:\\Users\\张’s file\\Herdr";
const dest = "C:\\repo\\it's 中文 $x";
const guest = "/home/user/it's 中文 $x";
const distro = "Ubuntu";
const unc = "\\\\wsl.localhost\\Ubuntu\\home\\user\\it's 中文 $x";
const ok = value => ({ code: 0, stdout: JSON.stringify(value) });

// Run both sides of the go/stop exchange without an OS clipboard.
function fixture({ ready, result = ok({ imageName: "image.png" }), invalidate = false } = {}) {
  let active = true, signal, reply;
  const calls = [], disk = new Map(), gates = new Set();
  const gate = home + "/data/file-explorer/paste-id";
  const fs = {
    mkdir: async (path, opts) => { if (!opts?.recursive) gates.add(path); },
    rmdir: async path => { gates.delete(path); },
    exists: async path => disk.has(path),
    readFile: async path => {
      if (!disk.has(path)) throw Error("missing");
      if (invalidate && path.endsWith("/ready")) active = false;
      return disk.get(path);
    },
    writeFile: async (path, text) => {
      disk.set(path, text);
      signal = path.slice(gate.length + 1);
      reply(signal === "go" ? result : { code: 20 });
    },
    unlink: async path => { disk.delete(path); },
  };
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (!ready) return result;
    disk.set(gate + "/ready", ready);
    return new Promise(resolve => { reply = resolve; });
  };
  const { paste } = functionsFrom(source("paste"), {
    appHome: () => home, exec, fs, randomUUID: () => "id", createHash,
  }, ["paste"]);
  const wslFiles = functionsFrom(source("wsl-files"), { paste }, ["readClipboard"]);
  const read = (wsl = false) =>
    wslFiles.readClipboard(wsl && distro, wsl ? guest : dest, () => active, { sleep });
  return { read, calls, disk, wslFiles, signal: () => signal, clean() {
    assert.equal(disk.size, 0);
    assert.equal(gates.size, 0);
  } };
}

test("one invocation reads and saves a screenshot, including WSL translation and folder approval", async () => {
  for (const wsl of [false, true]) {
    const f = fixture({ ready: wsl ? unc : dest });
    assert.equal((await f.read(wsl)).imageName, "image.png");
    assert.equal(f.signal(), "go");
    assert.equal(f.calls.length, 1);
    const [cmd, ...args] = f.calls[0];
    assert.equal(cmd, wsl ? "sh" : "powershell.exe");
    if (wsl) {
      assert.equal(args[3], guest);
      assert.match(args[1], /wslpath -w/);
      assert.match(args[1], /wslpath -u/);
      assert.ok(!args[1].includes(guest) && !args.at(-1).includes(guest));
    } else assert.ok(args.at(-1).includes("it''s 中文 $x"));
    assert.ok(args.at(-1).includes("张’’s file"));
    assert.ok(!args.at(-1).includes("\\\\?\\"));
    f.clean();
  }
});

test("stale projects, wrong drives, foreign WSL distros and ambiguous Windows names deny publication", async () => {
  for (const [wsl, ready, invalidate] of [
    [false, dest, true], [true, unc, true], [false, "D:\\other"], [true, unc.replace("Ubuntu", "Debian")],
    [true, unc + "\\.."], [true, "\\\\network\\file"], [true, unc + "\\CON.txt"],
  ]) {
    const f = fixture({ ready, invalidate });
    assert.ok((await f.read(wsl)).error);
    assert.equal(f.signal(), "stop");
    f.clean();
  }
});

test("only valid local destinations can request clipboard access", async () => {
  const f = fixture();
  const ops = functionsFrom(source("ops"), {
    wslFiles: f.wslFiles, window: () => ({ platform: "windows" }), settings: () => ({ wsl: distro }),
  }, ["clipboardFiles"]);
  for (const change of [{ on: "remote" }, { to: "../src" }, { to: "/tmp" }, { root: "relative" }]) {
    assert.ok((await ops.clipboardFiles({ root: "/home/demo", to: "src", ...change })).error);
  }
  assert.equal(f.calls.length, 0);
  f.clean();
});

test("errors, mismatched replies and fake image names cannot acknowledge a paste or trigger retries", async () => {
  for (const result of [{ code: 1 }, { code: 17 }, { code: 18 }, { code: 19 }, ok([]),
    ok({ imageName: "image-01.png" }), ok({ imageName: "../image.png" }),
    ok({ imageName: "image.png", paths: [] }), { code: 0, stdout: "incomplete" }]) {
    const f = fixture({ ready: dest, result });
    assert.ok((await f.read()).error, JSON.stringify(result));
    assert.equal(f.calls.length, 1);
    f.clean();
  }
  const forged = fixture();
  assert.ok((await forged.read()).error);
  forged.clean();
  const files = fixture({ result: ok([dest]) });
  assert.deepEqual(Array.from((await files.read()).paths), [dest]);
  assert.equal(files.signal(), undefined);
  files.clean();
});
