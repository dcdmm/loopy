import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom } from "./mod-view.mjs";

const file = new URL("../mods/loopy-projects/launch-menu.js", import.meta.url);
const codex = { key: "codex", name: "Codex", installed: true, run: ["codex", "--no-daemon"] };
const pi = { key: "pi", name: "Pi", installed: true, run: ["pi"] };

function host() {
  const { cx, settle } = events();
  const space = { id: "one", active: true, machine: null };
  const state = {
    wsl: "Ubuntu", space, settle, cache: { "": [codex, pi], build: [pi] },
    checks: [], writes: 0, redraws: 0, focused: 0, commands: [], closed: [],
  };
  cx.focus_handle = () => ({ focus() { state.focused++; } });
  cx.notify = () => state.redraws++;
  function element() {
    const el = new Proxy({}, { get: (_, method) => (value) => {
      if (method === "on_key_down") state.key = key => value({ key, modifiers: {} });
      return el;
    } });
    return el;
  }
  const { LaunchMenu } = functionsFrom(file, {
    settings: () => ({ wsl: state.wsl }), spaces: () => [space],
    knownAgents({ on }) { state.checks.push(on); return state.result; },
    shared: key => key === "new-menu.agents" ? state.cache : undefined,
    setShared(key, value) { assert.equal(key, "new-menu.agents"); state.writes++; state.cache = value; },
    theme: () => ({}), window: () => ({}), keys: () => [], formatShortcut: () => "",
    h_flex: element, v_flex: element, div: element, svg: element, image: element,
    props: () => ({ overlay: 9 }), closeOverlay: id => state.closed.push(id),
    startTerminal: (key, args) => state.commands.push([key, { ...args }]),
  }, ["LaunchMenu"]);
  state.open = result => { state.result = result; return new LaunchMenu(cx); };
  return state;
}

test("reopening the menu renders cached agents immediately without duplicate broadcasts or notifications", async () => {
  const h = host();
  for (let i = 0; i < 10; i++) {
    const menu = h.open([{ run: [...codex.run], installed: true, name: "Codex", key: "codex" }, structuredClone(pi)]);
    assert.deepEqual(menu.agents, [codex, pi]);
    await h.settle();
  }
  assert.equal(h.focused, 10);
  assert.equal(h.checks.length, 10); // Keep Herdr's program invalidation and usage ranking.
  assert.equal(h.writes, 0);
  assert.equal(h.redraws, 0);
});

test("order, argv, appearance and installation changes refresh once each and keep other machines intact", async () => {
  const h = host();
  const custom = { ...pi, run: ["pi", "-p", "two words"] };
  const renamed = { ...custom, name: "Local Pi" };
  for (const agents of [[pi, codex], [custom, codex], [renamed, codex], [renamed, { ...codex, installed: false }]]) {
    const menu = h.open(agents);
    await h.settle();
    assert.deepEqual(h.cache[""], agents);
    assert.deepEqual(h.cache.build, [pi]);
    menu.render({});
  }
  assert.equal(h.writes, 4);
  assert.equal(h.redraws, 0); // setShared already invalidates all views.
  h.key("2");
  h.key("1");
  assert.deepEqual(h.commands, [["tab.new", { space: "one", argv: custom.run }]]);
  assert.deepEqual(h.closed, [9]);
});

test("errors retain cached choices and a later check can recover without overwriting a concurrent update", async () => {
  const h = host();
  const failed = h.open(Promise.reject(new Error("offline")));
  await h.settle();
  assert.equal(failed.failed, true);
  assert.deepEqual(failed.agents, [codex, pi]);
  assert.equal(h.redraws, 1);
  const retry = h.open([pi]);
  h.cache = { ...h.cache, "": [pi] };
  await h.settle();
  assert.deepEqual(retry.agents, [pi]);
  assert.equal(h.redraws, 2);
  assert.equal(h.writes, 0);
});

test("a switch of machine or distribution discards an old check and its shortcuts", async () => {
  for (const change of [h => { h.space.machine = "build"; }, h => { h.wsl = "Debian"; }]) {
    const h = host();
    const menu = h.open([pi]);
    menu.render({});
    change(h);
    await h.settle();
    h.key("1");
    assert.equal(h.writes, 0);
    assert.deepEqual(h.commands, []);
  }
});
