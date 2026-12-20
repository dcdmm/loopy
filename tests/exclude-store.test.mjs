import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events, functionsFrom } from "./mod-view.mjs";

const source = name => new URL("../mods/file-explorer/" + name + ".js", import.meta.url);
const rules = (pattern, enabled = true) => JSON.stringify({
  "files.exclude": { [pattern]: true }, "files.excludeEnabled": enabled,
});

function fixture(host = {}) {
  const values = new Map();
  const logic = functionsFrom(source("exclude"), {
    shared: key => values.get(key), setShared: (key, value) => values.set(key, value),
  }, ["publishExcludes", "validatePattern"]);
  const api = functionsFrom(source("exclude-store"), { ...logic, appHome: () => "C:/app", ...host },
    ["parseSettings", "formatSettings", "settingsPath", "readSettings", "saveSettings", "RuleWatcher"]);
  const active = () => Object.keys(values.get("files.exclude") ?? {});
  return { ...api, values, active };
}

test("the settings file validates patterns, keeps unrelated fields and allows an empty list", () => {
  const { formatSettings, parseSettings } = fixture();
  const raw = '\uFEFF{"other":{"count":7},"files.exclude":{"**/out":true}}';
  assert.equal(parseSettings(raw).enabled, true);
  assert.deepEqual(JSON.parse(formatSettings(raw, {}, false)), {
    other: { count: 7 }, "files.exclude": {}, "files.excludeEnabled": false,
  });
  assert.deepEqual(JSON.parse(formatSettings(null, { "**/keep": false })), {
    "files.exclude": { "**/keep": false },
  });
  for (const text of ["", "{", "[]", "{}", '{"files.exclude":[]}', '{"files.exclude":{},"files.excludeEnabled":null}',
    '{"files.exclude":{"a":"true"}}', rules("../outside"), rules("x".repeat(201)),
    JSON.stringify({ "files.exclude": Object.fromEntries(Array.from({ length: 65 }, (_, i) => [i, true])) })]) {
    assert.throws(() => parseSettings(text));
    assert.throws(() => formatSettings(text, {}));
  }
});

test("saving publishes only checked snapshots and never overwrites external edits", async t => {
  const root = await mkdtemp(join(tmpdir(), "loopy files "));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "loopy"));
  let writes = 0;
  const readTextFile = path => readFile(path, "utf8").catch(e => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  const { saveSettings, readSettings, active, values } = fixture({
    appHome: () => root, readTextFile,
    async writeTextFile(path, text, expected) {
      if (await readTextFile(path) !== expected) throw Error("stale snapshot");
      writes++;
      await writeFile(path, text);
    },
  });
  const first = rules("**/build", false);
  assert.equal(await readSettings(), null);
  await saveSettings(first, null);
  await saveSettings(first, first);
  assert.equal(writes, 1);
  assert.deepEqual(active(), ["**/build"]);
  assert.equal(values.get("files.excludeEnabled"), false);
  await assert.rejects(saveSettings("{}", first), /files.exclude/);
  const external = rules("**/新目录");
  await writeFile(join(root, "loopy", "settings.json"), external);
  await assert.rejects(saveSettings(first, first), /changed on disk/);
  await assert.rejects(saveSettings(rules("**/old"), first), /changed on disk/);
  assert.equal(await readSettings(), external);
  assert.equal(writes, 1);
  assert.deepEqual(active(), ["**/build"]);
});

test("watcher accepts external edits, skips partial files and cannot publish after closing", async () => {
  const { cx, settle } = events();
  const reads = [], watches = [];
  const { active, RuleWatcher, saveSettings } = fixture({
    readTextFile() {
      const read = Promise.withResolvers();
      reads.push(read);
      return read.promise;
    },
    writeTextFile: async () => {},
    watchFolder(path) {
      const w = Promise.withResolvers();
      watches.push({ path, changed: () => w.resolve(["settings.json"]) });
      w.promise.cancel = () => w.resolve([]);
      return w.promise;
    },
  });
  const watcher = new RuleWatcher();
  cx.sleep = async () => {};
  watcher.start(cx);
  assert.equal(watches[0].path, "C:/app/loopy");
  const tick = () => new Promise(resolve => setImmediate(resolve));
  async function change() { watches.at(-1).changed(); await tick(); }
  reads[0].resolve(rules("old"));
  await tick();
  assert.deepEqual(active(), ["old"]);
  await change();
  reads[1].resolve("{");
  await tick();
  assert.deepEqual(active(), ["old"]);
  await change();
  reads[2].resolve(rules("edited"));
  await tick();
  assert.deepEqual(active(), ["edited"]);
  await change();
  await saveSettings(rules("saved"), rules("edited"));
  reads[3].resolve(rules("stale"));
  await tick();
  assert.deepEqual(active(), ["saved"]);
  await change();
  watcher.stop();
  reads[4].resolve(rules("late"));
  await settle();
  assert.deepEqual(active(), ["saved"]);
});

test("failed watches use a slow retry and resume the native watch", async () => {
  const { cx, settle } = events();
  const pause = Promise.withResolvers(), wait = Promise.withResolvers();
  const delays = [];
  let attempt = 0;
  const { active, RuleWatcher } = fixture({
    watchFolder() {
      if (++attempt === 1) return Promise.reject(Error("unavailable"));
      wait.promise.cancel = () => wait.resolve([]);
      return wait.promise;
    },
    readTextFile: async () => rules(String(attempt)),
  });
  cx.sleep = ms => { delays.push(ms); return pause.promise; };
  const watcher = new RuleWatcher();
  watcher.start(cx);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(active(), ["1"]);
  assert.deepEqual(delays, [5000]);
  pause.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(active(), ["2"]);
  watcher.stop();
  await settle();
});
