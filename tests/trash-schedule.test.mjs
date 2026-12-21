import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "./mod-view.mjs";

const src = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const encode = policy => JSON.stringify({ "files.exclude": {}, "files.trash": policy });
const defaults = { autoClean: true, retentionDays: 30, maxSizeGB: 5, intervalDays: 1 };

function setup() {
  const state = { distro: "Ubuntu", now: 1, text: encode(undefined), calls: [] };
  const host = {
    Date: { now: () => state.now },
    settings: () => ({ wsl: state.distro }), window: () => ({ platform: "windows" }),
    async readSettings() { return state.text; },
    async manageTrash(action, policy, distro) { state.calls.push([action, { ...policy }, distro]); },
  };
  const { wsl } = functionsFrom(src("ops"), { ...host }, ["wsl"]);
  const { parseSettings } = functionsFrom(src("exclude-store"), {}, ["parseSettings"]);
  return { state, parseSettings, ...functionsFrom(src("trash-schedule"), { ...host, wsl, parseSettings },
    ["scheduleTrash","checkTrash"]) };
}

test("WSL runs only after startup, deduplicates concurrent checks and honors the saved interval", async () => {
  const { state, checkTrash, scheduleTrash } = setup();
  const timers = [], cx = { timer: {
    after: (delay, fn) => timers.push([delay, fn]), every: (delay, fn) => timers.push([delay, fn]),
  }, spawn: fn => fn(cx) };
  scheduleTrash({}, cx);
  assert.equal(state.calls.length, 0);
  assert.ok(timers[0][0] > 0);
  await Promise.all([timers[0][1](cx), checkTrash({})]);
  assert.deepEqual(state.calls, [["cleanup", defaults, "Ubuntu"]]);
  state.text = encode({ intervalDays: 3, maxSizeGB: 9 });
  state.now += 86400000;
  await timers[1][1](cx);
  assert.equal(state.calls.length, 1);
  state.now += 2 * 86400000;
  await timers[1][1](cx);
  assert.deepEqual(state.calls[1], ["cleanup", { ...defaults, intervalDays: 3, maxSizeGB: 9 }, "Ubuntu"]);
});

test("disabled, missing, malformed, remote and native Windows settings never authorize cleanup", async () => {
  const { state, checkTrash, scheduleTrash, parseSettings } = setup();
  for (const invalid of [null, [], 1, { unknown: 2 }, { autoClean: "true" }, { maxSizeGB: 0 },
    { retentionDays: 1.5 }, { intervalDays: -1 }, { maxSizeGB: 1025 }]) {
    state.text = encode(invalid);
    assert.throws(() => parseSettings(state.text));
    await checkTrash({});
  }
  for (const raw of [null, "{", encode({ autoClean: false })]) {
    state.text = raw;
    await checkTrash({});
  }
  state.text = encode(defaults);
  await checkTrash({ on: "remote" });
  await checkTrash({ closed: true });
  state.distro = null;
  scheduleTrash({}, {});
  await checkTrash({});
  assert.equal(state.calls.length, 0);
});
