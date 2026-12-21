import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { functionsFrom } from "./mod-view.mjs";

const src = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const ok = stdout => ({ code: 0, stdout, stderr: "" });
function fixture(exec, distro = "Ubuntu") {
  const requests = [], asked = [], calls = [];
  const ops = functionsFrom(src("ops"), {
    settings: () => ({ wsl: distro }), window: () => ({ platform: "windows" }),
    setShared: (_, r) => requests.push(r),
    appHome: () => fileURLToPath(new URL("..", import.meta.url)),
    readTextFile: file => readFileSync(file, "utf8"),
    exec: (name, args) => { calls.push([name, ...args]); return exec(name, args); },
  }, ["perform", "canTrash", "canShiftDelete", "canShare", "trashName", "wsl", "request", "under", "base", "parent"]);
  const { rows } = functionsFrom(src("menu"), {
    window: () => ({ platform: "windows" }), ops, external: { choices: () => [] }, askToDelete: (...args) => asked.push(args),
  }, ["rows"]);
  return { ...ops, rows, requests, asked, calls };
}

test("WSL menus distinguish recoverable and confirmed permanent actions, including selections", () => {
  const h = fixture(), root = "/home/user", paths = ["a", "b"];
  const rows = h.rows({ root, paths });
  const actions = rows.filter(r => r.icon === "trash");
  assert.equal(actions.length, 1);
  assert.equal(actions[0].label, "Delete");
  assert.equal(actions[0].tip, "Move to Trash\nShift + Delete to permanently delete");
  actions[0].act();
  assert.equal(h.requests[0].op, "trash");
  assert.deepEqual(Array.from(h.requests[0].paths), paths);
  actions[0].permanent();
  assert.equal(h.asked.length, 1);
  assert.equal(h.requests.length, 1);
  assert.match(h.rows({ root: "/mnt/c/src", path: "f" }).find(r => r.label === "Delete").tip, /Move to Recycle Bin/);
  assert.ok(h.rows({ root, paths, on: "ssh" }).some(r => r.label === "Delete Permanently…" && !r.permanent));
  const win = fixture(null, null);
  const row = win.rows({ root: "C:/src", path: "f" }).find(r => r.label === "Delete");
  assert.match(row.tip, /Move to Recycle Bin/);
  row.permanent();
  assert.equal(win.asked.length, 1);
  assert.equal(win.requests.length, 0);
});

test("no Windows or WSL trash request can target the tree root", async () => {
  for (const distro of [null, "Ubuntu"]) {
    const h = fixture(() => ok(""), distro);
    for (const from of [null, "", ".", "..", "a/..", "/"]) {
      const result = await h.perform({ op: "trash", root: distro ? "/home/repo" : "C:/repo", from });
      assert.match(result.error, /Invalid trash path/);
    }
    assert.deepEqual(h.calls, []);
  }
});

test("WSL panel passes an isolated receipt to Python and preserves a newer file", { skip: process.platform !== "linux" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "loopy delete "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = fixture((name, args) => {
    if (name !== "python3") throw Error("unexpected program");
    const { status: code, stdout, stderr } = spawnSync(name, args, {
      encoding: "utf8", env: { ...process.env, HOME: root, XDG_DATA_HOME: root + "/data" },
    });
    return { code, stdout, stderr };
  });
  const from = "草案 ' \n👋.txt", path = join(root, from);
  writeFileSync(path, "original");
  const result = await h.perform({ op: "trash", root, from });
  assert.ok(result.trashed, result.error);
  assert.equal(existsSync(path), false);
  const restore = { op: "restore", root, to: from, trashed: result.trashed };
  writeFileSync(path, "new");
  assert.match((await h.perform(restore)).error, /already exists/);
  assert.equal(readFileSync(path, "utf8"), "new");
  unlinkSync(path);
  assert.equal((await h.perform(restore)).error, undefined);
  assert.equal(readFileSync(path, "utf8"), "original");
  assert.equal((await h.perform(restore)).error != null, true);
});

test("missing helper, remote paths and invalid receipts cannot fall back to deletion or a move", async () => {
  const h = fixture(() => { throw Error("python3 unavailable"); });
  const r = { op: "trash", root: "/home/u", from: "notes" };
  for (const request of [{ ...r, from: "../x" }, { ...r, from: "" }, { ...r, on: "ssh" },
    { ...r, root: "/mnt", from: "c" }, { ...r, root: "/mnt/c", from: "dir\\..\\b" },
    { ...r, op: "restore", to: "notes", trashed: "/home/other" }])
    assert.ok((await h.perform(request)).error);
  assert.equal(h.calls.length, 0);
  assert.match((await h.perform(r)).error, /python3 unavailable/);
  assert.deepEqual(h.calls.map(c => c[0]), ["python3"]);
});

test("Windows mounts verify their parent and use the matching user's Recycle Bin for restore", async () => {
  const root = "/mnt/c/Work", from = "it's [中文].txt";
  const item = "C:\\$Recycle.Bin\\S-1-5-21-123\\$Rxyz.txt";
  const h = fixture(cmd => cmd === "wslpath" ? ok("C:\\Work\n") : ok(item));
  const result = await h.perform({ op: "trash", root, from });
  assert.equal(result.trashed, item);
  assert.deepEqual(h.calls[0], ["wslpath", "-w", root]);
  assert.equal(h.calls[1][0], "powershell.exe");
  assert.ok(h.calls[1].at(-1).includes("'C:\\Work\\it''s [中文].txt'"));
  assert.match(h.calls[1].at(-1), /ReparsePoint/);
  const restore = { op: "restore", root, to: from, trashed: result.trashed };
  assert.ok((await h.perform({ ...restore, trashed: "C:\\Work\\other" })).error);
  assert.equal((await h.perform(restore)).error, undefined);
  const scripts = h.calls.filter(c => c[0] === "powershell.exe");
  assert.equal(scripts.length, 2);
  assert.match(scripts[1].at(-1), /WindowsIdentity/);
  assert.match(scripts[1].at(-1), /OriginalPath \$record/);
  assert.match(scripts[1].at(-1), /\[IO.Directory\]::Move/);
  const link = fixture(() => ok("C:\\elsewhere\n"));
  assert.ok((await link.perform({ op: "trash", root, from })).error);
  assert.deepEqual(link.calls, [["wslpath", "-w", root]]);
});
