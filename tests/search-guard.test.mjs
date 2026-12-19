import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { functionsFrom } from "./mod-view.mjs";
import * as search from "../mods/project-search/search.js";

const load = host => functionsFrom(new URL("../mods/project-search/ops.js", import.meta.url),
  { search, ...host }, ["find", "token", "replace", "restore"]);

test("broad include filters never search or edit Git metadata, including linked worktrees",
  { skip: process.platform !== "linux" }, async t => {
    const root = mkdtempSync(join(tmpdir(), "loopy search "));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args) => {
      const r = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    const put = (p, value) => writeFileSync(join(root, p), value);
    const read = p => readFileSync(join(root, p), "utf8");
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "main", "--allow-empty");
    git("worktree", "add", "-q", "-b", "other", "main-linked");
    git("remote", "add", "origin", "main");
    mkdirSync(join(root, "nested/.git"), { recursive: true });
    put("nested/.git/HEAD", "main\n");
    put("nested/app.txt", "main\n");
    put(".gitignore", "main\n");
    const metadata = [".git/HEAD", ".git/config", "nested/.git/HEAD", "main-linked/.git"];
    const before = metadata.map(read);
    const ops = load({
      needsGit: () => false,
      sh: async (args, { cwd }) => {
        const { status: code, stdout, stderr } = spawnSync("sh", args, { cwd, env, encoding: "utf8" });
        return { code, stdout, stderr };
      },
      readTextFile: async p => readFileSync(p, "utf8"),
      writeTextFile: async (p, value, expected) => {
        assert.equal(readFileSync(p, "utf8"), expected);
        writeFileSync(p, value);
      },
    });
    for (const include of ["", "*", "**/*", "nested", ".git", ".git/HEAD", ".gitignore"]) {
      const o = { include, ignored: true, query: "main", cs: true, replacing: true, to: "topic" };
      const found = await ops.find(root, null, o, null, ops.token());
      const paths = found.files.map(f => f.path);
      assert.deepEqual(paths, { nested: ["nested/app.txt"], ".git": [], ".git/HEAD": [],
        ".gitignore": [".gitignore"] }[include] ?? [".gitignore", "nested/app.txt"], include);
      const { changed, missed } = await ops.replace(root, null, found.files.map(f => ({ path: f.path, edits: f.matches })));
      assert.equal(missed.length, 0);
      assert.equal(changed.length, paths.length);
      for (const p of paths) assert.equal(read(p), "topic\n");
      assert.deepEqual(metadata.map(read), before);
      assert.equal((await ops.restore(null, changed)).restored, paths.length);
    }
  });

test("stale replacement and undo plans cannot read or write Git files on either host", async () => {
  const calls = [];
  const ops = load({
    readTextFile: async p => { calls.push(p); return "main"; },
    writeTextFile: async p => calls.push(p),
    remote: { write: async p => calls.push(p) },
  });
  for (const on of [null, "remote"]) {
    for (const [root, path] of [["/repo", ".git/config"], ["/repo", "a/.git"], ["C:\\repo", "a\\.GIT\\HEAD"],
      ["/repo/.git", "HEAD"], ["/repo", "../.git/logs/HEAD"]]) {
      const plan = [{ path, edits: [{ line: 1, full: "main", start: 0, end: 4, hit: "main", to: "topic" }] }];
      assert.equal((await ops.replace(root, on, plan)).missed.length, 1);
      assert.equal((await ops.restore(on, [{ abs: root + "/" + path, path, after: "main", before: "old" }])).missed.length, 1);
      assert.equal((await ops.find(root + "/.git", on, {}, null, "test")).count, 0);
    }
  }
  assert.deepEqual(calls, []);
});
