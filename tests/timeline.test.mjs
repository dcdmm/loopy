import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { events, functionsFrom, view } from "./mod-view.mjs";
import * as turns from "../mods/loopy-timeline/turns.js";
import pi, { timeline as piTimeline } from "../pi/loopy-timeline.js";

function row(text = "", wrapped = false) {
  return { cells: Array.from(text, text => ({ text: text === " " ? "" : text, wide: text === "你" })), wrapped };
}
const lines = n => Array.from({ length: n }, () => row("  output"));
const read = rows => (from, count) => {
  assert.ok(from >= 0 && count > 0 && count <= 128);
  return { total: rows.length, rows: rows.slice(from, from + count) };
};
const scan = (rows, options = {}) => turns.scan({
  agent: "codex", read: read(rows), known: new Set(), pause: async () => true, progress() {}, ...options,
});
const positions = data => data.items.map(item => [item.row, item.text]);
const scroll = { offset: 100, len: 20, from_bottom: 80, total: 200 };
const focus = { pane: "p", terminal: "t1", shown: "t1" };
const pane = { pane: "p", terminal: "t1", scroll, program: { key: "codex" } };

function codexScreen() {
  const screen = lines(34);
  screen[28] = row("       ↓ Back to bottom · esc   ");
  screen[29] = row("");
  screen[30] = row(" › 草稿");
  return screen;
}

test("Codex only recognizes the native return hint above the input on a stable screen", () => {
  const screen = codexScreen();
  assert.equal(turns.codexBackVisible(read(screen)), true);
  assert.equal(turns.codexBackVisible(() => null), false);
  assert.equal(turns.codexBackVisible(read([...screen, ...lines(25)])), false);
  assert.equal(turns.codexBackVisible((i, n) => i ? read(screen.slice(1))(i, n) : read(screen)(i, n)), false);
  for (const [i, text] of [[28, "· ↓ Back to bottom · esc"], [29, "…"], [30, "$ shell"]]) {
    const changed = screen.slice();
    changed[i] = row(text);
    assert.equal(turns.codexBackVisible(read(changed)), false);
  }
});

test("history keeps the active tab and its input without a second pane header or rail", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  const session = layout.children.find(c => c.id === "work").children.find(c => c.id === "session-view");
  assert.equal(session.type, "stack");
  const [area, history] = session.children;
  assert.equal(session.active, area.id);
  assert.equal(area.id, "work-body");
  const normal = area.children[0].children[0].children.find(c => c.id === "main");
  assert.equal(normal.content.pane.header.content.mod, "git-diff");
  assert.equal(history.id, "codex-history");
  assert.equal(history.type, "column");
  assert.equal(history.children.length, 2);
  const [messages, composer] = history.children;
  assert.deepEqual(messages.content, { mod: "loopy-timeline", props: { transcript: true } });
  assert.deepEqual(composer.content, { tab: "active" });
  assert.ok(composer.min >= 110 && composer.size.px >= 144, "reserve the input and both status lines");
  assert.notEqual(history.resizable, false);
  const margin = area.children.at(-1);
  assert.equal(margin.content.mod, "loopy-timeline");
  assert.equal(margin.size.px, 8);
});

test("the target follows the focused terminal, never another agent in the same project", () => {
  const pick = (p, f = focus) => turns.target(f, [pane, { ...pane, pane: "q", terminal: "t2", ...p }], []);
  assert.equal(pick({}).id, "t1");
  assert.equal(pick({}, { ...focus, shown: "t2" }), null);
  for (const extra of [{ app: "claude", scroll: null }, { program: { key: "shell" } }, { terminal: null }]) {
    assert.equal(turns.target(focus, [{ ...pane, ...extra }], []), null);
  }
  for (const [app, expected] of [["claude-code", "claude"], ["antigravity", "agy"], ["agy.exe", "agy"],
    ["codex.exe", "codex"], ["Codex CLI", "codex"], ["OpenAI Codex", "codex"]]) {
    assert.equal(turns.target(focus, [{ ...pane, app }], []).agent, expected);
  }
  const instance = pid => turns.target(focus, [pane], [{ address: "t1", foreground: { pid } }]);
  assert.notEqual(instance(1).key, instance(2).key);
});

test("fullscreen Codex leaves native folding in place and jumps only on a prompt click", async () => {
  const full = { ...pane, scroll: null, app: "codex", cwd: "/work/My project" };
  const here = { ...focus, space: "s" };
  const calls = [], { cx, settle } = events();
  const prompts = [{ ordinal: 3, text: "第一条" }, { ordinal: 9, text: "第二条" }];
  const thread = "aaaad100-0001-4432-b121-123456780000";
  const model = turns.target(here, [full], []);
  assert.equal(model.agent, "codex");
  assert.notEqual(model.key, turns.target(here, [pane], []).key);
  let timer, historyReads = 0, replyReads = 0, click, hover, screenReads = 0;
  let screen = lines(34);
  cx.timer.after = (_ms, f) => { timer = f; return { cancel() { timer = null; } }; };
  const el = new Proxy({}, { get: (_, method) => arg => {
    if (method === "on_item_click") click = arg;
    if (method === "on_hover") hover = arg;
    return el;
  } });
  const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => here, panes: () => [full], terminals: () => [],
    checking: () => false, run: (name, args) => calls.push([name, args.child ?? args.keys ?? args.pane]),
    theme: () => ({}), div: () => el, h_flex: () => el, v_flex: () => el, svg: () => el,
    HoverCard: { new: () => el }, v_virtual_list: () => el,
    VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    terminalRows(id, from, count) {
      assert.equal(id, full.terminal);
      screenReads++;
      return read(screen)(from, count);
    },
    codexHistory: async () => { historyReads++; return { thread, prompts }; },
    codexTranscript: async id => {
      assert.equal(id, thread);
      replyReads++;
      return prompts.map(p => ({ ...p, answer: "reply" }));
    },
  });
  mod.init();
  mod.render(cx);
  assert.equal(timer, undefined);
  assert.equal(historyReads, 0);
  assert.equal(click, undefined);
  full.title = "示例 | My project";
  mod.render(cx);
  timer(cx);
  await settle();
  mod.render(cx);
  assert.equal(historyReads, 1);
  assert.deepEqual(positions(mod), [[null, "第一条"], [null, "第二条"]]);
  hover(true, cx);
  assert.equal(replyReads, 0);
  assert.equal(screenReads, 0);
  assert.deepEqual(calls, []);
  click("prompt-9", cx);
  await settle();
  assert.equal(replyReads, 0);
  assert.deepEqual(calls.splice(0), [["pane.focus", "p"]]);
  screen = codexScreen();
  click("prompt-9", cx);
  assert.deepEqual(calls.splice(0), [["pane.focus", "p"], ["terminal.send_key", "ctrl-end"]]);
  click("prompt-3", cx);
  await settle();
  assert.equal(replyReads, 1);
  assert.deepEqual(calls, [["layout.select", "codex-history"]]);
});

test("Codex restores the full terminal on the last tick or a new turn", async () => {
  const { cx, settle } = events(), calls = [], timers = [];
  cx.timer.after = (_ms, fn) => { timers.push(fn); return { cancel() {} }; };
  const full = { ...pane, scroll: null, app: "codex", cwd: "/work", title: "Code", status: "idle" };
  const terminal = { address: full.terminal, turn: 1 };
  const prompts = [1, 2, 3].map(ordinal => ({ ordinal, text: "问题" + ordinal }));
  const el = new Proxy({}, { get: () => () => el });
  let transcript = false;
  const { Timeline } = functionsFrom(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, View: class {}, props: () => ({ transcript }), checking: () => false,
    focused: () => focus, panes: () => [full], terminals: () => [terminal],
    terminalRows: (_id, i, n) => read(codexScreen())(i, n),
    codexTranscript: async () => prompts, VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    div: () => el, h_flex: () => el, svg: () => el, theme: () => ({}),
    run(name, arg) {
      if (name === "layout.select") assert.equal(arg.stack, "session-view");
      if (name === "terminal.send_key") assert.equal(arg.terminal, full.terminal);
      calls.push([name, arg.child ?? arg.keys ?? arg.pane]);
    },
    Transcript: class {
      open(session) { this.session = session; this.index = session.index; }
      render() { return el; }
      close() { this.session = null; }
    },
  }, ["Timeline"]);
  const rail = new Timeline(), reader = new Timeline();
  rail.init();
  rail.reset(turns.target(focus, [full], [terminal]).key);
  rail.items = turns.codexItems(prompts, []);
  rail.history = { thread, prompts };
  transcript = true;
  reader.init();
  reader.rail = () => el;
  const open = async () => {
    rail.jump(rail.key, rail.items[0], cx);
    await settle();
    reader.render(cx);
    assert.equal(reader.reader.index, 0);
  };
  await open();
  reader.jump(reader.key, reader.items.at(-1), cx);
  timers.shift()(cx);
  assert.deepEqual(calls.splice(0), [
    ["layout.select", "codex-history"], ["layout.select", "work-body"], ["pane.focus", "p"],
    ["terminal.send_key", "ctrl-end"],
  ]);
  await open();
  terminal.turn++;
  reader.render(cx);
  assert.equal(reader.reader.session, null);
  timers.shift()(cx);
  assert.deepEqual(calls.splice(0), [
    ["layout.select", "codex-history"], ["layout.select", "work-body"], ["pane.focus", "p"],
  ]);
  await open();
  reader.jump(reader.key, null, cx);
  full.title = "Another conversation";
  timers.shift()(cx);
  assert.deepEqual(calls, [["layout.select", "codex-history"], ["layout.select", "work-body"]]);
});

const piPane = { ...pane, app: "pi", scroll: null };
const zone = "\x1b]133;A\x07";
const end = "\x1b]133;B\x07\x1b]133;C\x07";
const user = text => [zone + "\x1b[48;5;12m    \x1b[49m", "  \x1b[32m" + text + "\x1b[0m ", end];
const piLines = () => [...user("继续"), zone, "  继续", end + "  answer", "tool output",
  ...user("再试一次 🐧"), ...user("继续"), "unsent draft"];
function fullscreen(lines = piLines()) {
  const view = {};
  const box = { scrollView: view, scrollContentLines: lines };
  return {
    mode: "fullscreen", currentLayout: { primaryScrollView: view, root: { children: [{}, box] } },
    viewportTop: 12, isFollowingOutput: true,
    scrollBy(delta) { this.viewportTop += delta; this.isFollowingOutput = false; },
    scrollToBottom() { this.viewportTop = 12; this.isFollowingOutput = true; },
  };
}

test("Pi is local to a Herdr terminal, even in fullscreen and under the Windows shell", () => {
  const target = foreground => turns.target(focus, [piPane], [{ address: "t1", foreground }]);
  assert.equal(target({ name: "pi", pid: 7 }).pid, 7);
  assert.equal(target({ name: "pwsh.exe", pid: 7 }).pid, undefined);
  assert.equal(target().agent, "pi");
  assert.notEqual(target().key, turns.target(focus, [{ ...piPane, scroll }], []).key);
  assert.equal(turns.target({ ...focus, shown: "remote/t1" }, [{ ...piPane, terminal: "remote/t1" }], []), null);
  assert.equal(turns.target(focus, [{ ...piPane, app: "agy" }], []), null);
  assert.equal(turns.current([], null), -1);
  const old = process.env.HC_TERMINAL_ID;
  try {
    delete process.env.HC_TERMINAL_ID;
    pi({ on() { assert.fail("Pi outside Herdr must stay untouched"); } });
  } finally { if (old !== undefined) process.env.HC_TERMINAL_ID = old; }
});

test("Pi fullscreen excludes answers and drafts, and rejects stale, foreign and non-prompt targets", () => {
  const lines = piLines(), tui = fullscreen(lines);
  const snapshot = piTimeline(tui, "session", {});
  const { version } = snapshot;
  assert.deepEqual(positions(snapshot), [[0, "继续"], [7, "再试一次 🐧"], [10, "继续"]]);
  assert.equal(piTimeline(tui, "session", { version, row: 3 }).moved, false);
  assert.equal(piTimeline(tui, "other", { version, row: 0 }).moved, false);
  assert.equal(tui.viewportTop, 12);
  assert.equal(piTimeline(tui, "session", { version, row: 0 }).scroll.offset, 0);
  assert.equal(piTimeline(tui, "session", { version, row: 7 }).scroll.offset, 7);
  assert.equal(piTimeline(tui, "session", { version, row: null }).scroll.from_bottom, 0);
  assert.equal(tui.isFollowingOutput, true);
  lines.unshift("reflow");
  assert.equal(piTimeline(tui, "session", { version, row: 0 }).moved, false);
  assert.equal(tui.viewportTop, 12);
  assert.equal(piTimeline({ mode: "fullscreen" }, "session", {}).error, "unsupported");
});

test("Pi regular uses the retained screen, including versions that strip markers before output", () => {
  const raw = piLines();
  const buffer = lines(200);
  buffer[31] = row("  继续");
  buffer[38] = row("  再试一次 🐧");
  buffer[41] = row("  different message after redraw");
  for (const stripped of [true, false]) {
    const data = piTimeline({
      mode: "regular", childLines: stripped ? { lines: raw } : undefined,
      captureRenderState: () => ({ previousLines: stripped ? [] : raw, previousViewportTop: 150 }),
    }, "session", {});
    const items = turns.regularPrompts(data, scroll, read(buffer));
    assert.deepEqual(positions({ items }), [[31, "继续"], [38, "再试一次 🐧"]]);
    assert.equal(turns.sameRow(read(buffer), items[1]), true);
    assert.deepEqual(turns.regularPrompts({ ...data, top: 500 }, scroll, read(buffer)), []);
  }
});

test("the Pi rail requests previews only on demand and uses neither key injection nor shell scroll", async () => {
  const tui = fullscreen(), { cx, settle } = events(), calls = [];
  let focused = focus, online = false;
  const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => focused, panes: () => [piPane], terminals: () => [],
    checking: () => false, appHome: () => "/app", readTextFile: async path => {
      assert.equal(path, "/app/mods/loopy-timeline/pi-client.cjs");
      return "client";
    },
    async exec(name, args) {
      calls.push([name, ...args]);
      const request = JSON.parse(args.at(-1));
      return online ? { code: 0, stdout: JSON.stringify(piTimeline(tui, "A", request)) } : { code: 1 };
    },
    VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
  });
  const p = turns.target(focus, [piPane], []);
  mod.init();
  mod.reset(p.key);
  assert.equal(calls.length, 0);
  mod.refresh(p, cx);
  await settle();
  assert.match(mod.error, /\/reload/);
  online = true;
  mod.refresh(p, cx);
  await settle();
  assert.equal(mod.items.length, 3);
  mod.jump(p.key, mod.items[1], cx);
  await settle();
  assert.equal(tui.viewportTop, 7);
  assert.equal(mod.dismissed, true);
  mod.jump(p.key, null, cx);
  await settle();
  assert.equal(tui.viewportTop, 12);
  focused = { ...focus, shown: "t2" };
  mod.jump(p.key, mod.items[0], cx);
  await settle();
  assert.equal(calls.length, 4);
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 5), ["node", "-e", "client", "t1", "0"]);
    assert.doesNotMatch(args.at(-1), /继续|再试/);
  }
});

test("physical rows survive wide characters, soft wraps across a page and duplicate questions", async () => {
  const rows = lines(257);
  rows[0] = row("› 继续");
  rows[27] = row("  > a markdown quote");
  rows[40] = row("  › 1. approve command");
  rows[129] = row("› 你想要", true);
  rows[130] = row("什么 🐧");
  rows[155] = row("› 继续");
  rows[255] = row("› Write tests for @filename");
  assert.deepEqual(positions(await scan(rows)), [[0, "继续"], [129, "你想要什么 🐧"], [155, "继续"]]);
});

test("Claude and agy inputs are confirmed against rendered rows, history alone never creates a turn", async () => {
  const known = turns.inputLines('{"text":"another conversation"}\n{"display":"帮我改下"}\n{"display":"下一轮"}\n{');
  const rows = [row("❯ 看看效果"), row("> quoted answer"), row("│ 帮我改下 │"), row("> 下一轮"), ...lines(8)];
  assert.deepEqual(positions(await scan(rows, { known, agent: "claude" })), [[0, "看看效果"], [3, "下一轮"]]);
  assert.deepEqual(positions(await scan(rows, { known, agent: "agy" })), [[0, "看看效果"], [2, "帮我改下"], [3, "下一轮"]]);
});

test("cancelled scans stop after the first page, warm scans reuse only stable rows", async () => {
  const rows = lines(1000);
  rows[102] = row("› earlier");
  rows[777] = row("› later");
  rows[935] = row("› redrawn");
  let pages = 0;
  assert.equal(await scan(rows, { pause: () => { pages++; return false; } }), null);
  assert.equal(pages, 1);
  const previous = await scan(rows);
  rows[921] = row("› new");
  rows.push(...lines(12));
  let count = 0;
  const warm = await scan(rows, { previous, read: (i, n) => { count += n; return read(rows)(i, n); } });
  assert.ok(count < 300);
  assert.deepEqual(warm, await scan(rows));
  rows.splice(0, 48);
  rows.push(...lines(48));
  assert.deepEqual(await scan(rows, { previous: warm }), await scan(rows));
});

test("a jump scrolls the addressed view without selecting, typing, or jumping to stale content", async () => {
  const rows = lines(200);
  rows[34] = row("› first question");
  rows[148] = row("› second question");
  const commands = [], { cx, settle } = events();
  let active = focus;
  let reads = 0;
  const timeline = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => active, panes: () => [pane], terminals: () => [],
    checking: () => false, run: (...args) => commands.push(JSON.parse(JSON.stringify(args))),
    VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    terminalRows: (id, i, n) => { assert.equal(id, "t1"); reads++; return read(rows)(i, n); },
    home: () => "/mock", readTextFile: async () => null,
  });
  timeline.init();
  const target = turns.target(focus, [pane], []);
  timeline.reset(target.key);
  assert.equal(reads, 0);
  timeline.refresh(target, cx);
  await settle();
  const [first, second] = timeline.items;
  assert.equal(turns.current(timeline.items, scroll), 0);
  assert.equal(turns.current(timeline.items, { ...scroll, from_bottom: 0 }), 1);
  assert.equal(turns.destination(scroll, 198), 80);
  assert.equal(turns.destination(scroll, 0), -100);
  timeline.jump(target.key, first, cx);
  timeline.jump(target.key, second, cx);
  timeline.jump(target.key, null, cx);
  active = { ...focus, terminal: "t2", shown: "t2" };
  timeline.jump(target.key, first, cx);
  timeline.jump(target.key, null, cx);
  active = focus;
  rows[34] = row("› different question");
  timeline.jump(target.key, first, cx);
  await settle();
  assert.equal(timeline.items[0].text, "different question");
  assert.deepEqual(commands, [
    ["terminal.scroll", { terminal: "t1", lines: -67 }],
    ["terminal.scroll", { terminal: "t1", lines: 47 }],
    ["terminal.scroll", { terminal: "t1", to: "bottom" }],
  ]);
});

test("Claude hover is lazy, leaving cancels a pending read, and a list click closes the card", async () => {
  const ids = new Map(), actions = [], { cx, settle } = events();
  let timer, reads = 0, open = 0, select;
  cx.timer.after = (_ms, fn) => { timer = fn; return { cancel() { timer = null; } }; };
  function element() {
    const node = {};
    const el = new Proxy(node, { get: (_, k) => (a, b) => {
      if (k === "id") ids.set(a, node);
      if (k === "when" && a) b(el);
      if (k === "on_item_click") select = a;
      if (k === "on_hover" || k === "on_click") node[k] = a;
      return el;
    } });
    return el;
  }
  const rows = lines(200);
  rows[8] = row("❯ Plan");
  rows[151] = row("❯ Review");
  const timeline = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => focus, panes: () => [{ ...pane, app: "claude" }], terminals: () => [],
    checking: () => false, run: (name, arg) => actions.push([name, arg.lines ?? arg.to]),
    div: element, h_flex: element, v_flex: element, svg: element, theme: () => ({}),
    VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    HoverCard: { new: () => { open++; return element(); } },
    v_virtual_list: (_id, n, _h, key, render) => {
      assert.equal(key(1), "151");
      assert.equal(render({ start: 0, end: n }).length, 2);
      return element();
    },
    terminalRows: (_id, i, n) => { reads++; return read(rows)(i, n); },
    home: () => "/mock", readTextFile: async () => null,
  });
  timeline.init();
  timeline.render();
  const hover = over => ids.get("timeline-rail").on_hover(over, cx);
  hover(true);
  hover(false);
  assert.equal(timer, null);
  assert.equal(reads, 0);
  hover(true);
  timer(cx);
  await settle();
  timeline.render();
  select("151", cx);
  timeline.render();
  assert.equal(open, 2);
  assert.deepEqual(actions, [["terminal.scroll", 50]]);
  hover(true);
  timeline.render();
  assert.equal(open, 3);
  ids.get("timeline-latest").on_click({}, cx);
  assert.deepEqual(actions[1], ["terminal.scroll", "bottom"]);
});

const thread = "11111111-2222-3333-4444-555555555555";
const other = "22222222-2222-3333-4444-555555555555";
const namedPane = { ...pane, title: "⠋ 修复时间轴 | loopy", cwd: "/home/loopy", status: "working" };

test("Codex resolves only an explicit resume ID or a unique, up-to-date local title", () => {
  const here = (title, argv) => turns.target(focus, [{ ...namedPane, title }], [{ address: "t1", foreground: { argv } }]);
  const named = here(namedPane.title);
  assert.equal(named.key, here("⠙ 修复时间轴 | loopy").key);
  assert.equal(named.key, here("✳ 修复时间轴 | loopy").key);
  assert.notEqual(named.key, here("新的对话 | loopy").key);
  const entry = (id, name) => JSON.stringify({ id, thread_name: name }) + "\n";
  const index = entry(thread, "修复时间轴") + entry(other, "修复时间轴");
  assert.equal(turns.codexThread(named.codex, index), null);
  assert.equal(turns.codexThread(named.codex, index + entry(other, "另外一个") + "{"), thread);
  assert.equal(turns.codexThread(here("Codex", ["codex", "resume", other]).codex, null), other);
  assert.equal(here("Codex", ["codex", "resume", "--last"]).codex, null);
  const remote = turns.target({ ...focus, shown: "remote/t1" }, [{ ...namedPane, terminal: "remote/t1" }], []);
  assert.equal(remote.codex, null);
});

test("a resumed Codex session aligns duplicate questions from the end and ignores a matching draft", async () => {
  const prompts = ["继续", "试试\n多行", "继续", "继续"].map((text, ordinal) => ({ ordinal, text }));
  const buffer = lines(55);
  buffer[2] = row("› 试试");
  buffer[10] = row("› 继续");
  buffer[36] = row("› 继续");
  buffer[52] = row("› 继续");
  const visible = await scan(buffer, { known: new Set(["继续"]) });
  const merged = turns.codexItems(prompts, visible.items);
  assert.deepEqual(positions({ items: merged }), [[null, "继续"], [2, "试试 多行"], [10, "继续"], [36, "继续"]]);
  assert.deepEqual(merged.map(turns.itemKey), ["prompt-0", "prompt-1", "prompt-2", "prompt-3"]);
  assert.equal(turns.current(merged, { offset: 9, from_bottom: 12 }), 2);
  assert.equal(turns.codexItems(null, visible.items), visible.items);
  assert.equal(turns.railSize(124, 750).ticks, 124);
  const { ticks, gap } = turns.railSize(2000, 240);
  assert.ok(ticks * (gap + 2) <= 240 && gap >= 2);
});

test("Codex populates without hover, scopes old replies to their thread, and scrolls retained rows", async () => {
  const { cx, settle } = events(), eventsSent = [], requests = [];
  const buffer = lines(200);
  buffer[66] = row("› 最后一条");
  const prompts = Array.from({ length: 124 }, (_, i) => ({ ordinal: 10 * i, text: i === 123 ? "最后一条" : "继续" }));
  let timer, currentPane = namedPane;
  cx.timer.after = (_ms, f) => { timer = f; return { cancel() { timer = null; } }; };
  const el = new Proxy({}, { get: () => () => el });
  const timeline = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => focus, panes: () => [currentPane], terminals: () => [],
    checking: () => false, terminalRows: (_id, i, n) => read(buffer)(i, n),
    codexHistory: async session => { requests.push(session); return { thread, prompts }; },
    theme: () => ({}), div: () => el, h_flex: () => el, v_flex: () => el, svg: () => el,
    HoverCard: { new: () => el }, VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    v_virtual_list: () => el, run: (k, a) => eventsSent.push([k, a.lines ?? a.child]),
    codexTranscript: async (id, cwd) => {
      assert.deepEqual([id, cwd], [thread, namedPane.cwd]);
      return prompts.map(p => ({ ...p, answer: "reply" }));
    },
  });
  timeline.init();
  timeline.render(cx);
  assert.equal(requests.length, 0);
  timer(cx);
  timer = null;
  await settle();
  timeline.render(cx);
  assert.equal(timer, null);
  assert.equal(requests.length, 1);
  assert.equal(timeline.items.length, 124);
  const key = timeline.key, first = timeline.items[0];
  timeline.jump(key, first, cx);
  await settle();
  assert.deepEqual(eventsSent, [["layout.select", "codex-history"]]);
  timeline.jump(key, timeline.items[123], cx);
  assert.deepEqual(eventsSent[1], ["terminal.scroll", -35]);
  currentPane = { ...namedPane, status: "done" };
  timeline.render(cx);
  const deferred = timer;
  timeline.jump(key, first, cx);
  currentPane = { ...namedPane, title: "另一条会话 | loopy" };
  timeline.render(cx);
  deferred(cx);
  timeline.jump(key, first, cx);
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(eventsSent.length, 2);
  assert.equal(timeline.history, null);
});

test("inline history wraps CJK and emoji, preserves code and locates adjacent duplicate questions", async () => {
  const items = [
    { text: "问👩‍💻题\n第二行", answer: "第 **1** 轮\n\x60\x60\x60js\n2 ** 3\n\x60\x60\x60" },
    { text: "继续", answer: "again" },
    { text: "继续", answer: "" },
  ];
  const { rows, starts } = await turns.transcriptLines(items, 4, async () => true);
  assert.equal(rows[1].text, "问👩‍💻");
  assert.equal(rows[2].text, "题");
  assert.equal(rows[1].marker, "›");
  assert.equal(rows[2].marker, "");
  assert.equal(rows.filter(r => r.marker === "›").length, 3);
  assert.equal(rows.filter(r => r.marker === "•").length, 2);
  assert.ok(rows.map(r => r.text).join("").includes("第 1 轮2 ** 3"));
  assert.equal(turns.promptAt(starts, starts[2] - 1), 1);
  assert.equal(turns.promptAt(starts, starts[2]), 2);
  assert.equal(turns.promptAt(starts, rows.length + 15), 2);
});

test("long history yields inside a single reply and between short lines without losing text", async () => {
  const glyphs = ["字", "e\u0301", "🇹🇼", "👩‍💻", "界", "a", "👍🏽"];
  const answer = glyphs.join("").repeat(5000);
  let pauses = 0;
  const plan = await turns.transcriptLines([{ text: "问题", answer }], 2, async () => { pauses++; return true; });
  assert.ok(pauses > 1);
  const reply = plan.rows.filter(r => !r.prompt && r.text);
  assert.equal(reply.map(r => r.text).join(""), answer);
  assert.deepEqual(reply.slice(0, glyphs.length).map(r => r.text), glyphs);
  assert.equal(reply.filter(r => r.marker).length, 1);

  const items = Array.from({ length: 135 }, () => ({ text: "继续", answer: "- 行\r\n".repeat(24) }));
  let stopped = 0;
  assert.equal(await turns.transcriptLines(items, 90, async () => { stopped++; return false; }), null);
  assert.equal(stopped, 1);
  const all = await turns.transcriptLines(items, 90, async () => true);
  assert.equal(all.starts.length, items.length);
  assert.equal(all.rows.filter(r => r.text === "- 行").length, 135 * 24);
});

test("reader waits for measured width, cancels stale layouts and honors the latest click", async () => {
  const { cx, settle } = events(), timers = new Set(), moves = [];
  const el = new Proxy({}, { get: () => () => el });
  const handle = {
    content_size: () => ({ height: 0 }), viewport_size: () => ({ height: 20 }),
    scroll_to_item: i => moves.push(i),
  };
  const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url), {
    ...turns, VirtualListScrollHandle: { new: () => handle }, Scrollbar: { vertical: () => el },
    div: () => el, h_flex: () => el, svg: () => el, v_virtual_list: () => el,
  }, ["Transcript"]);
  cx.timer.after = (_ms, fn) => { timers.add(fn); return { cancel: () => timers.delete(fn) }; };
  cx.timer.every = () => ({ cancel() {} });
  let reads = 0, exits = 0;
  const items = [{ text: "a", get answer() { reads++; return "汉".repeat(4500); } }, { text: "b" }];
  const reader = new Transcript({ focus_handle: () => ({ focus() {} }) });
  const render = () => reader.lines({}, 10, 20, 1, cx);
  reader.open({ items, index: 0 }, cx);
  render();
  assert.equal(reader.layout, null);
  reader.width = 900;
  reader.height = 500;
  render();
  reader.width = 600;
  render();
  render();
  reader.seek(1, cx);
  reader.key("pagedown", cx);
  assert.equal(reads, 0);
  await settle();
  assert.equal(reads, 1);
  assert.equal(reader.plan.rows[4].text.length, Math.floor(reader.columns / 2));
  render();
  for (const fn of timers) fn(cx);
  assert.deepEqual(moves, [reader.plan.starts[1]]);
  reader.width = 800;
  render();
  reader.key("escape", cx, () => { exits++; reader.close(); });
  await settle();
  assert.equal(exits, 1);
  assert.equal(reader.plan, null);
  assert.equal(reads, 1);
});

test("the measured Windows row height keeps long jumps aligned in both directions", () => {
  const height = 534, count = 4400, step = 18.8;
  let offset = 0;
  const handle = {
    offset: () => ({ y: offset }), content_size: () => ({ height: count * step }),
    viewport_size: () => ({ height }),
    scroll_to_item(center, mode) {
      assert.equal(mode, "center");
      offset = Math.max(0, (center + 0.5) * step - height / 2);
    },
  };
  const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url),
    { ...turns, VirtualListScrollHandle: { new: () => handle } }, ["Transcript"]);
  const reader = new Transcript({ focus_handle: () => ({ focus() {} }) });
  reader.count = count;
  reader.lineHeight = 19;
  for (const row of [27, 36, 1008, 3607, 9, 0]) {
    reader.reveal(row);
    assert.equal(reader.top(), row);
  }
});

test("inline jumps use one session, restore retained lines, and release history when changing tabs", async () => {
  const { cx, settle } = events(), sent = [], moves = [], timers = [];
  cx.timer.after = (_ms, action) => { timers.push(action); return { cancel() {} }; };
  const buffer = lines(200);
  buffer[65] = row("› 原文");
  const entries = [{ ordinal: 1, text: "继续" }, { ordinal: 2, text: "继续" }, { ordinal: 3, text: "原文" }];
  const visible = turns.codexItems(entries, [{ row: 65, head: "› 原文", text: "原文", wrapped: false }]);
  let current = { ...focus, tab: "a" }, transcript = false;
  const el = new Proxy({}, { get: () => () => el });
  const { Timeline } = functionsFrom(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, View: class {}, props: () => ({ transcript }), focused: () => current, panes: () => [namedPane],
    terminals: () => [], checking: () => false, terminalRows: (_id, i, n) => read(buffer)(i, n),
    theme: () => ({}), div: () => el, h_flex: () => el, v_flex: () => el, svg: () => el,
    HoverCard: { new: () => el }, VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    v_virtual_list: () => el, run: (name, arg) => sent.push([name, arg.child ?? arg.lines ?? arg.to ?? arg.pane]),
    codexTranscript: async () => entries.map(e => ({ ...e, answer: "private" })),
    Transcript: class {
      open(session) { this.session = session; this.index = session.index; }
      seek(index) { moves.push(index); }
      render() { return el; }
      close() { this.session = null; }
    },
  }, ["Timeline"]);
  const rail = new Timeline(), reader = new Timeline();
  rail.init();
  rail.reset(turns.target(current, [namedPane], []).key);
  rail.history = { thread, prompts: entries };
  rail.items = visible;
  transcript = true;
  reader.init();
  const open = async () => {
    rail.jump(rail.key, visible[0], cx);
    await settle();
    reader.render(cx);
    assert.equal(reader.reader.index, 0);
  };
  await open();
  reader.jump(reader.key, reader.items[1], cx);
  assert.deepEqual(moves, [1]);
  reader.jump(reader.key, reader.items[2], cx);
  timers.shift()(cx);
  assert.deepEqual(sent, [
    ["layout.select", "codex-history"], ["terminal.scroll", -36], ["layout.select", "work-body"], ["pane.focus", "p"],
  ]);
  await open();
  buffer[65] = row("different");
  reader.jump(reader.key, reader.items[2], cx);
  assert.deepEqual(moves, [1, 2]);
  current = { ...current, tab: "b", pane: "q" };
  reader.render(cx);
  assert.equal(reader.reader.session, null);
  assert.equal(timers.length, 0);
  assert.deepEqual(sent.slice(4), [["layout.select", "codex-history"], ["layout.select", "work-body"]]);
});

test("a click after late Codex replay rechecks physical rows before opening local replies", async () => {
  const { cx, settle } = events(), actions = [];
  const buffer = lines(200);
  buffer[71] = row("› 问题 124 🐧");
  const prompts = [{ ordinal: 1231, text: "问题 124 🐧" }];
  const timeline = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => focus, panes: () => [namedPane], terminals: () => [],
    checking: () => false, terminalRows: (_id, i, n) => read(buffer)(i, n),
    VirtualListScrollHandle: { new: () => ({}) },
    run: (k, a) => actions.push([k, a.terminal, a.lines]),
  });
  timeline.init();
  timeline.reset(turns.target(focus, [namedPane], []).key);
  timeline.history = { thread, prompts };
  timeline.cache = { total: 30, items: [] };
  timeline.items = turns.codexItems(prompts, []);
  timeline.jump(timeline.key, timeline.items[0], cx);
  await settle();
  assert.deepEqual(actions, [["terminal.scroll", "t1", -30]]);
  assert.equal(timeline.items[0].row, 71);
});

test("the rail maps spaces between ticks and compressed histories without touching outside padding", () => {
  assert.equal(turns.railIndex(0, 420, 0), -1);
  assert.equal(turns.railIndex(1, 420, 0), 0);
  assert.equal(turns.railIndex(3, 420, -6), 0);
  assert.equal(turns.railIndex(3, 420, 2), 1);
  assert.equal(turns.railIndex(3, 420, 11), 2);
  assert.equal(turns.railIndex(3, 420, 14), -1);
  assert.equal(turns.railIndex(3, 420, NaN), -1);
  const { ticks, gap } = turns.railSize(2000, 420);
  const end = (ticks - 1) / 2 * (gap + 2);
  assert.equal(turns.railIndex(2000, 420, -end), 0);
  assert.equal(turns.railIndex(2000, 420, end), 1999);
});

function testElements(ids) {
  return function element() {
    const handlers = {};
    const el = new Proxy({}, { get: (_, k) => (a, b) => {
      if (k === "id") ids.set(a, handlers);
      if (k === "when" && a) b(el);
      if (k === "child" && typeof a === "string") handlers.text = a;
      if (k.startsWith("on_")) handlers[k] = k === "on_mouse_down" ? b : a;
      return el;
    } });
    return el;
  };
}

test("the history footer can return to the live terminal before messages finish loading", () => {
  const ids = new Map(), element = testElements(ids);
  const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url), {
    ...turns, VirtualListScrollHandle: { new: () => ({}) }, settings: () => ({}),
    div: element, h_flex: element, v_flex: element, svg: element,
  }, ["Transcript"]);
  const cx = { focus_handle: () => ({}), stop_propagation() {} };
  const reader = new Transcript(cx);
  reader.session = { items: [{ text: "之前" }, { text: "最后" }] };
  reader.index = 0;
  let exits = 0;
  reader.render({}, element(), () => exits++, cx);
  const footer = ids.get("codex-bottom");
  assert.equal(footer.text, "↓ Back to bottom · esc");
  assert.equal(footer.on_mouse_move, undefined);
  assert.equal(footer.on_mouse_down, undefined);
  assert.equal(exits, 0);
  footer.on_click({}, cx);
  assert.equal(exits, 1);
  ids.get("codex-history").on_key_down({ key: "escape" }, cx);
  assert.equal(exits, 2);
});

function hoverFixture(extra = {}) {
  const { cx, settle } = events(), queue = new Set(), ids = new Map(), actions = [], centers = [];
  cx.timer.after = (ms, fn) => {
    const entry = { ms, fn };
    queue.add(entry);
    return { cancel() { queue.delete(entry); } };
  };
  const element = testElements(ids);
  const buffer = lines(200);
  const items = [10, 50, 70, 125, 162].map((pos, i) => {
    const text = "Question " + i;
    buffer[pos] = row("› " + text);
    return { text, row: pos, head: "› " + text, wrapped: false };
  });
  const timeline = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => focus, panes: () => [namedPane], terminals: () => [],
    checking: () => false, settings: () => ({ zoom: 2 }), theme: () => ({}),
    terminalRows: (_id, i, n) => read(buffer)(i, n),
    div: element, h_flex: element, v_flex: element, svg: element,
    HoverCard: { new: element }, v_virtual_list: element, Scrollbar: { vertical: element },
    VirtualListScrollHandle: { new: () => ({
      offset: () => ({ y: 2 * 28.8 }), content_size: () => ({ height: 5 * 28.8 }),
      scroll_to_item(i) { centers.push(i); },
    }) },
    run: (action, arg) => actions.push([action, arg.child ?? arg.lines ?? arg.to]),
    ...extra,
  });
  timeline.init();
  timeline.reset(turns.target(focus, [namedPane], []).key);
  timeline.items = items;
  timeline.cache = { total: 200, items };
  timeline.render();
  cx.stop_propagation = () => {};
  const event = (index, pressed_button) => ({
    pressed_button, local_position: { x: 5, y: 56 + (index - 2) * 16 }, bounds: { height: 112, width: 16 },
  });
  const move = (index, pressed) => ids.get("timeline-rail").on_mouse_move(event(index, pressed), cx);
  const down = index => ids.get("timeline-rail").on_mouse_down(event(index, "left"), cx);
  const click = (id = "timeline-rail") => ids.get(id).on_click({}, cx);
  return { timeline, queue, actions, centers, move, down, click, ids, settle, cx };
}

test("hover previews the prompt list only, and a completed click navigates", () => {
  const { timeline, queue, actions, centers, move, down, click, ids, cx } = hoverFixture();
  move(1);
  move(1);
  move(4);
  assert.deepEqual(centers, [1, 4]);
  assert.equal(queue.size, 0);
  assert.equal(ids.get("timeline-choices").on_mouse_move, undefined);
  assert.equal(ids.get("timeline-latest").on_mouse_move, undefined);
  down(4);
  move(2, "left");
  click();
  down(3);
  ids.get("timeline-rail").on_hover(false, cx);
  click();
  down(2);
  assert.deepEqual(actions, []);
  click();
  assert.deepEqual(actions, [["terminal.scroll", -31]]);
  assert.equal(timeline.dismissed, true);
  click("timeline-latest");
  assert.deepEqual(actions[1], ["terminal.scroll", "bottom"]);
});

test("hovering over older prompts never loads replies or opens history before a click", async () => {
  let reads = 0;
  const { timeline, actions, move, down, click, settle, queue } = hoverFixture({
    codexTranscript: async () => { reads++; return prompts; },
  });
  const prompts = timeline.items.map(({ text }, ordinal) => ({ text, ordinal }));
  timeline.items = turns.codexItems(prompts, []);
  timeline.history = { thread, prompts };
  timeline.render();
  move(0);
  move(3);
  await settle();
  assert.equal(queue.size, 0);
  assert.equal(reads, 0);
  assert.deepEqual(actions, []);
  down(3);
  click();
  await settle();
  assert.equal(reads, 1);
  assert.deepEqual(actions, [["layout.select", "codex-history"]]);
});

test("a stationary Pi hover loads previews without changing its viewport", async () => {
  const tui = fullscreen(), requests = [], before = tui.viewportTop;
  const { timeline, move, settle, cx } = hoverFixture({
    panes: () => [piPane], appHome: () => "/app", readTextFile: async () => "client",
    async exec(_name, args) {
      const request = JSON.parse(args.at(-1));
      requests.push(request);
      return { code: 0, stdout: JSON.stringify(piTimeline(tui, "A", request)) };
    },
  });
  move(2);
  timeline.refresh(turns.target(focus, [piPane], []), cx);
  await settle();
  assert.deepEqual(requests, [{}]);
  assert.equal(tui.viewportTop, before);
  assert.equal(timeline.dismissed, false);
});
