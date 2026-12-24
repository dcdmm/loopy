import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "./mod-view.mjs";

const source = name => new URL("../mods/loopy-sessions/" + name + ".js", import.meta.url);
const stock = { section: "terminal", keys: "ctrl-v", action: "terminal.paste_image" };
const native = ["terminal.paste_image"];
const alt = address => ["terminal.send_key", { terminal: address, keys: "alt-v" }];

function fixture(bindings = [stock], platform = "windows") {
  const calls = [], shortcuts = [], notices = [];
  let next;
  const state = {
    focus: { terminal: "t1" }, clipboardReads: 0, terminalReads: 0,
    terminals: [{ address: "t1", state: "live" }], panes: [{ terminal: "t1", app: "pi" }],
  };
  const host = {
    ...functionsFrom(source("reader"), {}, ["agents", "agentKey"]),
    window: () => ({ platform }), keys: () => bindings, focused: () => state.focus,
    terminals: () => { state.terminalReads++; return state.terminals; }, panes: () => state.panes,
    run: (action, args) => {
      calls.push(args ? [action, { ...args }] : [action]);
      if (state.fail) throw Error("terminal closed");
    },
    notify: n => notices.push(n.title),
    nextCommand: () => new Promise(resolve => { next = resolve; }),
  };
  const paste = functionsFrom(source("terminal-paste"), host, ["bindTerminalPaste", "pasteTerminal"]);
  const { listenInbox } = functionsFrom(source("inbox"), { ...host, ...paste }, ["listenInbox"]);
  listenInbox({
    bind_keys: list => shortcuts.push(...list.map(s => ({ ...s }))),
    spawn: task => task({ read_from_clipboard() { state.clipboardReads++; return state.text; } }),
  });
  return { calls, state, notices, shortcuts: shortcuts.filter(k => k.keystroke !== "alt-f8"),
    async press() { next("paste"); await new Promise(setImmediate); } };
}

test("only shadow default Ctrl+V on Windows in a focused Loopy terminal", async () => {
  const other = { ...stock, section: "mod:file-explorer", action: "files.paste" };
  assert.deepEqual(fixture([stock, other, { ...stock, keys: "ctrl-shift-v" }]).shortcuts, [
    { keystroke: "ctrl-v", context: "layout == loopy > Terminal", action: "loopy-sessions.paste" },
  ]);
  for (const bindings of [[], [{ ...stock, action: "terminal" }], [{ ...stock, action: "custom.paste" }],
    [stock, { ...stock, section: "global", keys: "Ctrl-v x" }],
    [stock, { ...stock, section: "layout:loopy", keys: "secondary-v" }]]) {
    const f = fixture(bindings);
    assert.deepEqual(f.shortcuts, []);
    await f.press();
    assert.equal(f.state.clipboardReads, 0);
    assert.deepEqual(f.calls, []);
  }
  assert.deepEqual(fixture([stock], "linux").shortcuts, []);
});

test("Ctrl+V follows Pi, agy, Claude and Codex across splits, replacements and floating terminals", async () => {
  const f = fixture();
  f.state.terminals.push({ address: "t2", state: "live", report: { app: "antigravity" } },
    { address: "t3", state: "live", program: { key: "claude-code" } },
    { address: "t4", state: "live", foreground: { name: "codex.exe" } });
  for (const focus of [{ terminal: "t1" }, { terminal: "t4", shown: "t2" }, { agent: "t3" }, { terminal: "t4" }]) {
    f.state.focus = focus;
    await f.press();
  }
  assert.deepEqual(f.calls, [alt("t1"), alt("t2"), alt("t3"), native]);
});

test("text uses native paste without inspecting processes, submitting or writing the clipboard", async () => {
  const f = fixture();
  for (const text of ["  ", "中文\nsecond line", "C:\\a b\\file.png"]) {
    f.state.text = text;
    await f.press();
  }
  assert.equal(f.state.terminalReads, 0);
  assert.deepEqual(f.calls, [native, native, native]);
});

test("remote terminals, shells and a missing target never receive an Agent shortcut", async () => {
  const f = fixture();
  f.state.focus = { terminal: "remote/t1" };
  await f.press();
  assert.equal(f.state.clipboardReads, 0);
  f.state.focus = { terminal: "t1" };
  f.state.terminals[0].foreground = { name: "bash" };
  await f.press();
  f.state.terminals[0].state = "finished";
  f.state.terminals[0].foreground = { name: "pi" };
  await f.press();
  f.state.focus = null;
  await f.press();
  assert.deepEqual(f.calls, [native, native, native]);
});

test("the foreground process wins over stale reports, with a fallback for runtime hosts", async () => {
  const f = fixture(), t = f.state.terminals[0];
  t.report = { app: "antigravity" };
  for (const name of ["agy", "codex", "nvim", "ssh", "node.exe", "pwsh.exe"]) {
    t.foreground = { name };
    await f.press();
  }
  assert.deepEqual(f.calls, [alt("t1"), native, native, native, alt("t1"), alt("t1")]);
});

test("a failed key is never replayed and does not stop the command listener", async () => {
  const f = fixture();
  f.state.fail = true;
  await f.press();
  f.state.fail = false;
  f.state.text = "later";
  await f.press();
  assert.deepEqual(f.calls, [alt("t1"), native]);
  assert.equal(f.notices.length, 1);
});
