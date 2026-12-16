import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom, events } from "./mod-view.mjs";

const worker = new URL("../mods/file-explorer/worker.js", import.meta.url);

function host(options = {}) {
  const { cx, settle } = events();
  const launches = [], files = new Map(), dirs = new Set(), exits = new Map();
  const fs = {
    async mkdir(dir) { dirs.add(dir); },
    async readdir(dir) { return [...files.keys()].filter(k => k.startsWith(dir + "/")).map(k => k.slice(dir.length + 1)); },
    async writeFile(path, contents) {
      if (path.endsWith("/stop")) return exits.get(path.slice(0, -5))?.();
      files.set(path, contents);
      if (!options.fail) {
        assert.ok(contents.endsWith("\n"));
        const paths = JSON.parse(contents);
        files.delete(path);
        files.set(path.replace(/\.req$/, ".json"), JSON.stringify({ paths }));
      }
    },
    async exists(path) { return files.has(path); },
    async readFile(path) { return files.get(path); },
    async unlink(path) { files.delete(path); },
    async rmdir(dir) { dirs.delete(dir); },
  };
  const exec = async (cmd, args, opts) => {
    launches.push({ cmd, args, opts });
    if (options.fail) throw Error("Python unavailable");
    await new Promise(resolve => exits.set([...dirs].at(-1), resolve));
    return { code: 0 };
  };
  const { FolderWorker } = functionsFrom(worker, { fs, exec, appHome: () => "C:\\Users\\Me\\Herdr" }, ["FolderWorker"]);
  const reader = new FolderWorker();
  const read = (paths, root = "/repo", cmd = "python3") => reader.read(cmd, ["-c", "# scan"], root, paths, cx);
  return { reader, read, launches, files, dirs, settle };
}

test("concurrent clicks use one WSL reader, independent replies and a private channel", async () => {
  const { reader, read, launches, files, dirs, settle } = host();
  const results = await Promise.all([read(["src"]), read(["lib"]), read(["测试/子目录"])]);
  assert.deepEqual(results.map(r => r.paths[0]), ["src", "lib", "测试/子目录"]);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].cmd, "python3");
  assert.equal(launches[0].args.at(-2), "/repo");
  assert.match(launches[0].args.at(-1), /^\/mnt\/c\/Users\/Me\/Herdr\/data\/file-explorer\/scan-/);
  reader.stop();
  await settle();
  assert.equal(dirs.size, 0);
  assert.equal(files.size, 0);
});

test("a new root retires the old reader and native Windows keeps its own path", async () => {
  const { reader, read, launches, dirs, settle } = host();
  await read(["src"]);
  await read(["src"], "D:/work", "py");
  assert.equal(launches.length, 2);
  assert.equal(launches[1].args.at(-2), "D:/work");
  assert.match(launches[1].args.at(-1), /^C:\\Users\\Me\\Herdr/);
  reader.stop();
  await settle();
  assert.equal(dirs.size, 0);
});

test("observing the channel's parent cannot cause a watch loop", async () => {
  const { read, launches } = host();
  assert.equal(await read([""], "/mnt/c/Users/Me"), null);
  assert.equal(await read([""], "C:/Users/me/Herdr", "py"), null);
  assert.equal(launches.length, 0);
});

test("a failed launch yields to the normal scanner and backs off", async () => {
  const { read, launches, files, dirs, settle } = host({ fail: true });
  assert.equal(await read([""]), null);
  await settle();
  assert.equal(await read(["src"]), null);
  assert.equal(launches.length, 1);
  assert.equal(dirs.size, 0);
  assert.equal(files.size, 0);
});
