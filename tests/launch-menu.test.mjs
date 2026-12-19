import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom } from "./mod-view.mjs";

const file = new URL("../mods/loopy-projects/launch-menu.js", import.meta.url);
const codex = { key: "codex", name: "Codex", installed: true, run: ["codex", "--no-daemon"] };
const pi = { key: "pi", name: "Pi", installed: true, run: ["pi"] };

const local = JSON.stringify([null, "Ubuntu"]);
const build = JSON.stringify(["build", "Ubuntu"]);
const rows = agents => agents.map(({ key, name, installed }) => ({ key, name, installed }));
const plain = value => JSON.parse(JSON.stringify(value));

function host() {
  const { cx, settle } = events();
  const space = { id: "one", active: true, machine: null };
  const state = {
    wsl: "Ubuntu", space, settle, cache: { [local]: rows([codex, pi]), [build]: rows([pi]) }, clicks: {},
    checks: [], writes: 0, redraws: 0, focused: 0, commands: [], closed: [],
  };
  cx.focus_handle = () => ({ focus() { state.focused++; } });
  cx.notify = () => state.redraws++;
  function element() {
    let id;
    const el = new Proxy({}, { get: (_, method) => (value) => {
      if (method === "id") id = value;
      if (method === "on_click") state.clicks[id] = () => value({}, cx);
      if (method === "on_key_down") state.key = key => value({ key, modifiers: {} }, cx);
      return el;
    } });
    return el;
  }
  const { LaunchMenu } = functionsFrom(file, {
    settings: () => ({ wsl: state.wsl }), spaces: () => [space],
    knownAgents({ on }) { state.checks.push(on); return state.result; },
    shared: key => key === "loopy-projects.launch-menu" ? state.cache : undefined,
    setShared(key, value) { assert.equal(key, "loopy-projects.launch-menu"); state.writes++; state.cache = value; },
    theme: () => ({}), window: () => ({}), keys: () => [], formatShortcut: () => "",
    h_flex: element, v_flex: element, div: element, svg: element, image: element,
    props: () => ({ overlay: state.overlay ?? 9 }), closeOverlay: id => state.closed.push(id),
    startTerminal: (key, args) => state.commands.push([key, { ...args }]),
  }, ["LaunchMenu"]);
  state.open = result => { state.result = result; return new LaunchMenu(cx); };
  return state;
}

test("reopening the menu renders cached agents immediately without duplicate broadcasts or notifications", async () => {
  const h = host();
  for (let i = 0; i < 10; i++) {
    const menu = h.open([{ run: [...codex.run], installed: true, name: "Codex", key: "codex" }, structuredClone(pi)]);
    assert.deepEqual(plain(menu.agents), rows([codex, pi]));
    await h.settle();
  }
  assert.equal(h.focused, 10);
  assert.equal(h.checks.length, 10); // Keep Herdr's program invalidation and usage ranking.
  assert.equal(h.writes, 0);
  assert.equal(h.redraws, 0);
});

test("only visible changes redraw the menu and other machines stay intact", async () => {
  const h = host();
  const custom = { ...pi, run: ["pi", "-p", "two words"] };
  const renamed = { ...custom, name: "Local Pi" };
  for (const agents of [[pi, codex], [custom, codex], [renamed, codex], [renamed, { ...codex, installed: false }]]) {
    const menu = h.open(agents);
    await h.settle();
    assert.deepEqual(plain(h.cache[local]), rows(agents));
    assert.deepEqual(h.cache[build], rows([pi]));
    menu.render({});
  }
  assert.equal(h.writes, 3); // argv changes do not affect the cached labels.
  assert.equal(h.redraws, 0); // setShared already invalidates all views.
  h.key("2");
  h.key("1");
  await h.settle();
  assert.deepEqual(h.commands, [["tab.new", { space: "one", argv: custom.run }]]);
  assert.deepEqual(h.closed, [9]);
});

test("errors retain cached choices and a later check can recover without overwriting a concurrent update", async () => {
  const h = host();
  const failed = h.open(Promise.reject(new Error("offline")));
  await h.settle();
  assert.equal(failed.failed, true);
  assert.deepEqual(plain(failed.agents), rows([codex, pi]));
  assert.equal(h.redraws, 1);
  const retry = h.open([pi]);
  h.cache = { ...h.cache, [local]: rows([pi]) };
  await h.settle();
  assert.deepEqual(plain(retry.agents), rows([pi]));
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

test("quick clicks and shortcuts follow the displayed agent, never its cached command or new rank", async () => {
  for (const pick of [h => h.key("1"), h => h.clicks.codex()]) {
    const h = host();
    const gate = Promise.withResolvers();
    const menu = h.open(gate.promise);
    menu.render({});
    pick(h);
    pick(h);
    assert.deepEqual(h.commands, []);
    assert.deepEqual(h.closed, []);
    const fresh = { ...codex, run: ["codex", "--new", "with spaces"] };
    h.overlay = 10; // Another view drew while knownAgents was pending.
    gate.resolve([pi, fresh]);
    await h.settle();
    assert.deepEqual(h.checks, [null]);
    assert.deepEqual(h.closed, [9]);
    assert.deepEqual(h.commands, [["tab.new", { space: "one", argv: fresh.run }]]);
    assert.ok(!JSON.stringify(h.cache).includes("--new"));
  }
});

test("refresh argv even if the program settings change while the popup is visible", async () => {
  const h = host();
  const menu = h.open([codex, pi]);
  await h.settle();
  menu.render({});
  const run = ["codex", "--profile", "today"];
  h.result = [{ ...codex, run }];
  h.clicks.codex();
  await h.settle();
  assert.deepEqual(h.commands, [["tab.new", { space: "one", argv: run }]]);
});

test("no launch on failure, removal, uninstallation, dismissal or a changed project", async () => {
  for (const change of ["failure", "removed", "missing", "closed", "project", "machine", "wsl", "terminal"]) {
    const h = host();
    const gate = Promise.withResolvers();
    const menu = h.open(gate.promise);
    menu.render({});
    h.key("1");
    if (change === "closed") menu.close();
    if (change === "project") h.space.id = "different";
    if (change === "machine") h.space.machine = "build";
    if (change === "wsl") h.wsl = "Debian";
    if (change === "terminal") h.clicks.terminal();
    if (change === "failure") gate.reject(Error("offline"));
    else gate.resolve(change === "removed" ? [pi] : [{ ...codex, installed: change !== "missing" }]);
    await h.settle();
    if (change === "failure") {
      menu.render({});
      h.clicks.codex();
      h.key("1");
      await h.settle();
    }
    assert.deepEqual(h.commands, change === "terminal" ? [["tab.new", { space: "one" }]] : [], change);
  }
});

test("Windows, two WSL distributions and a remote do not share cached menu entries", async () => {
  const h = host();
  for (const [wsl, machine, agent] of [[null, null, pi], ["Debian", null, codex], ["Ubuntu", "build", pi]]) {
    h.wsl = wsl;
    h.space.machine = machine;
    const menu = h.open([agent]);
    assert.deepEqual(plain(menu.agents), machine ? rows([pi]) : []);
    await h.settle();
    assert.deepEqual(plain(h.cache[JSON.stringify([machine, wsl])]), rows([agent]));
  }
  assert.deepEqual(plain(h.cache[local]), rows([codex, pi]));
});
