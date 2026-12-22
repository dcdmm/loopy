import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom } from "./mod-view.mjs";
const source = name => new URL("../mods/loopy-sessions/" + name + ".js", import.meta.url);
const id = "codex/thread-one";

function fixture() {
  const { cx, settle } = events(), values = new Map(), calls = [];
  const settings = { wsl: "Ubuntu" }, tabs = [{ id: "tab", name: "1", named: false }];
  const pane = { pane: "p1", terminal: "t1", tab: "tab", title: "Automatically generated CLI title" };
  const term = { address: "t1", state: "live", pid: 100, foreground: { pid: 120, name: "codex" } };
  const panes = [pane], terminals = [term];
  const host = {
    panes: () => panes, terminals: () => terminals, reportedAgents: () => [],
    spaces: () => [{ tabs }], settings: () => settings, window: () => ({ platform: "windows" }),
    shared: key => values.get(key), setShared: (key, value) => values.set(key, value),
  };
  const reader = functionsFrom(source("reader"), host, ["environment", "localTerminals", "identities"]);
  const { NameObserver, savedNames } = functionsFrom(source("names"), {
    ...host, ...reader,
    read: async (where, req) => {
      calls.push(req);
      return { running: { t1: { agent: "codex", id: "thread-one" } } };
    },
  }, ["NameObserver", "savedNames"]);
  const observer = new NameObserver();
  return { name: () => savedNames(settings)[id], update: () => observer.observe(cx), tab: tabs[0],
    calls, pane, term, panes, terminals, settings, settle, values, reader };
}

test("manual names follow the session after exit, not a terminal number or a profile", async () => {
  const f = fixture();
  f.update(); await f.settle();
  assert.equal(f.calls.length, 0);
  Object.assign(f.tab, { named: true, name: "字体测试" });
  f.update(); await f.settle();
  assert.equal(f.name(), "字体测试");
  f.pane.name = "窗口名称";
  f.update(); await f.settle();
  assert.equal(f.name(), "窗口名称");
  assert.equal(f.calls.length, 2);
  assert.ok(!JSON.stringify(f.calls).includes("窗口名称"));
  f.term.status = "blocked";
  f.pane.title = "a later reply";
  f.update(); await f.settle();
  assert.equal(f.calls.length, 2);
  f.terminals.pop();
  f.update(); await f.settle();
  assert.equal(f.name(), "窗口名称");
  f.settings.wsl = "other";
  assert.equal(f.name(), undefined);
  f.settings.wsl = null;
  assert.equal(f.name(), undefined);
  assert.ok(!JSON.stringify([...f.values]).includes("Automatically generated"));
});

test("ignore tab names in terminal splits and preserve them alongside editor panes", async () => {
  const f = fixture();
  Object.assign(f.tab, { named: true, name: "My tab" });
  f.panes.push({ terminal: "t2", tab: "tab" });
  f.update(); await f.settle();
  assert.equal(f.name(), undefined);
  f.panes[1].terminal = null;
  f.update(); await f.settle();
  assert.equal(f.name(), "My tab");
  f.panes[1].terminal = "t2";
  f.update(); await f.settle();
  assert.equal(f.name(), "My tab");
  f.panes.pop();
  f.tab.named = false;
  f.update(); await f.settle();
  assert.equal(f.name(), undefined);
});

test("a delayed name lookup cannot cross an address reuse or WSL change", async () => {
  for (const switchProfile of [true, false]) {
    const f = fixture();
    f.pane.name = "stale";
    f.update();
    if (switchProfile) f.settings.wsl = "other";
    else f.term.pid++;
    await f.settle();
    assert.equal(f.values.size, 0);
  }
});
