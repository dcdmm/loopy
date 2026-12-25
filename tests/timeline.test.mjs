import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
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

test("Lark Plus history uses the terminal's 500-unit column width", () => {
  const metrics = turns.transcriptMetrics({ font_family: "Loopy Lark Plus SC", font_size: 14 });
  assert.equal(metrics.cell, 14 * (500 / 833));
  assert.equal(turns.transcriptColumns(866, metrics.cell, { columns: 100 }), 98);
});

function codexScreen() {
  const screen = lines(34);
  screen[28] = row("       ↓ Back to bottom · esc   ");
  screen[29] = row("");
  screen[30] = row(" › 草稿");
  return screen;
}

const recent = [
  { label: "Worked for 2m 0s • 11:27", expandable: true },
  { label: "Worked for 3m 10s • Dec 17 at 21:16", expandable: true },
];
function partialScreen() {
  return [
    "    ▸ Ran echo test", "• 检查完成", "", "• 上一轮回复", "", "  " + recent[1].label,
    "", "› 继续", "", "▸ " + recent[0].label, "", "• 最后一轮回复", "", "",
    "› Ask Codex to do anything", "", "  model · ~", "  ← for agents · ? for shortcuts",
  ].map(s => row(s));
}

function beginningScreen() {
  const screen = partialScreen();
  screen[1] = row("  >_ OpenAI Codex (v0.178.0)");
  screen[12] = row(turns.BACK_TO_BOTTOM);
  screen[17] = row("  enter/esc latest · ? shortcuts");
  return screen;
}

const projected = [
  { text: "之前", ordinal: 1, answer: "上一轮回复", work: recent[1] },
  { text: "继续", ordinal: 2, answer: "最后一轮回复", work: recent[0] },
];

test("attach only to an idle local transcript matching the complete thread", () => {
  const check = (screen, items = projected) => turns.codexViewport(read(screen), items);
  assert.equal(check(partialScreen()), 18);
  assert.equal(check(partialScreen().slice(7)), 11);
  assert.equal(check(partialScreen(), projected.slice(1)), false);
  assert.equal(check(partialScreen(), [{ ...projected[1], answer: "" }]), false);
  assert.equal(check(lines(34).map(() => row())), null);
  const resuming = lines(20);
  resuming[2] = row("  Resuming session…");
  assert.equal(check(resuming), null);
  const narrow = partialScreen();
  narrow[17] = row("  ← for agents");
  assert.equal(check(narrow), 18);
  for (const [i, value] of [
    [0, "▾ Ran echo test"], [9, "▾ " + recent[0].label],
    [9, "▸ Worked for 4s • 11:27"], [12, turns.BACK_TO_BOTTOM], [14, "  /resume"],
    [17, "  Earlier messages available. enter/esc latest · ? shortcuts"],
    [17, "  ⚠ 1 warning · f2 to view"],
  ]) {
    const screen = partialScreen();
    screen[i] = row(value);
    assert.equal(check(screen), false, value);
  }
});

test("history leaves the native composer, multiline draft and pickers visible", () => {
  const screen = partialScreen();
  assert.deepEqual(turns.composerRows(read(screen), 18), { total: 18, reserve: 5 });
  screen.splice(15, 0, row("two"), row("three"), row("four"));
  assert.deepEqual(turns.composerRows(read(screen), 18), { total: 21, reserve: 8 });
  const menu = partialScreen();
  menu[14] = row("› /");
  menu.splice(13, 0, row("› /model   select"), row("  /resume  resume"), row("  /ide     connect"));
  assert.deepEqual(turns.composerRows(read(menu), menu.length), { total: 21, reserve: 8 });
  assert.deepEqual(turns.composerRows(read(lines(36)), 36), { total: 36, reserve: 36 });
});

test("Codex history leaves the sidebar edge draggable without moving the text or the rail", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  const side = layout.children.find(c => c.id === "sidebar");
  const size = { width: 1800, height: 980 };
  let zoom, overlay, mounts = 0;
  const { Timeline } = functionsFrom(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, View: class {}, layout: () => layout, settings: () => ({ zoom }),
    window: { viewport_size: () => size }, panes: () => [{ tab: "tab" }], terminalRows: () => null,
    openOverlay(spec) { overlay = spec; return ++mounts; }, closeOverlay() { overlay = null; },
  }, ["Timeline"]);
  const mod = new Timeline();
  mod.layer = { id: "t1", token: "test", tab: "tab", rows: 36, reserve: 5, base: { rows: [{}] } };
  for (zoom of [1, 1.25, 0.8, 1.5]) {
    for (const width of [side.min, 300, 391.5, side.max, 0]) {
      side.hidden = width === 0;
      if (width) side.size.px = width;
      mod.fit();
      const edge = 40 + width;
      const start = overlay.at.x / zoom;
      assert.ok(Math.abs(start - edge - (width ? 6 : 0)) < 1e-6, "leave the native resize strip clear");
      assert.ok(Math.abs(start + mod.layer.leftPadding - edge - 6) < 1e-6, "keep the text in place");
      assert.ok(Math.abs(start + overlay.width - (size.width / zoom - 8)) < 1e-6);
      assert.ok(Math.abs(mod.layer.width - (size.width / zoom - edge - 8)) < 1e-6, "wrap at the original width");
      const before = mounts;
      mod.fit();
      assert.equal(mounts, before);
    }
  }
  mod.close();
});

test("both clipped and already folded pages use one in-place list, no terminal keys or layout switch", async () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  for (const screen of [partialScreen(), [...lines(7), ...partialScreen().slice(7)]]) {
    const { cx, settle } = events(), actions = [];
    const here = { ...focus, tab: "tab" };
    const full = { ...pane, tab: "tab", scroll: null, cwd: "/root", title: "Demo", status: "idle" };
    const term = { address: "t1", turn: 0, foreground: { name: "codex", cwd: "/project", argv: ["codex", "resume", thread] } };
    const model = turns.target(here, [full], [term]);
    let fire, tick, split = false, found = true, paint, props = {};
    let now = 0, y = 252, reads = 0, railPaints = 0, listener;
    cx.timer.after = (_ms, f) => { fire = f; return { cancel() {} }; };
    cx.timer.every = (ms, f) => {
      assert.equal(ms, 150);
      tick = f;
      return { cancel() { tick = null; } };
    };
    const ids = new Map(), el = testElements(ids), settings = () => ({ zoom: 1.2 });
    const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url), {
      ...turns, settings, div: el, h_flex: el, Scrollbar: { vertical: el }, Date: { now: () => now },
      VirtualListScrollHandle: { new: () => ({
        offset: () => ({ y }), viewport_size: () => ({ height: 36 }), content_size: () => ({ height: 288 }),
        scroll_to_bottom() { actions.push("end"); }, scroll_to_item(i) { actions.push(i); },
      }) },
      v_virtual_list(_id, count, _height, _key, render) {
        assert.equal(render({ start: 0, end: count }).length, count);
        return el();
      },
    }, ["Transcript"]);
    const { Timeline } = functionsFrom(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
      ...turns, View: class {}, Transcript, div: el, theme: () => ({}),
      props: () => props, checking: () => false, focused: () => here,
      panes: () => split ? [full, { tab: "tab", pane: "q" }] : [full], terminals: () => [term],
      layout: () => layout, settings,
      window: { viewport_size: () => ({ width: 1320, height: 900 }) },
      terminalRows: (_id, i, n) => { reads++; return read(screen)(i, n); },
      openOverlay(spec) {
        assert.equal(spec.frame, "none");
        assert.equal(spec.at.x, 346 * 1.2);
        assert.equal(spec.at.y, 78 * 1.2);
        assert.equal(spec.width, 746);
        assert.ok(spec.height < 750 - 78 - 30 - 120);
        assert.deepEqual(Object.keys(spec.props), ["historyLayer"]);
        actions.push("mount");
        props = spec.props;
        return "overlay";
      },
      closeOverlay(id) { assert.equal(id, "overlay"); actions.push("close"); },
      codexHistory: async (session, _live, _inline, snapshot) => {
        assert.equal(session.cwd, "/project");
        actions.push(snapshot ? "snapshot" : "read");
        return found ? { thread, prompts: projected, items: projected } : null;
      },
      run(name) { assert.fail(name); },
    }, ["Timeline"]);
    const mod = new Timeline();
    mod.init();
    // The rail listener stays alive after mount and has its own task context.
    const spawn = cx.spawn;
    cx.spawn = fn => {
      if (!mod.cover) return spawn(fn);
      assert.equal(listener, undefined);
      listener = fn({ notify() { railPaints++; } });
    };
    function start() { mod.reset(model.key); mod.schedule(model, cx); }
    start();
    assert.deepEqual(actions, [], "native screen stays visible before the read");
    fire(cx);
    await settle();
    assert.deepEqual(actions.splice(0), ["snapshot", "mount"]);
    assert.equal(mod.layer.items, projected);
    assert.equal(mod.layer.index, 1);
    // One render only. Herdr need not redraw an overlay when its rail refreshes.
    const panel = new Timeline();
    const idleTasks = [];
    let interval;
    const panelCx = {
      focus_handle: () => ({}), notify() {},
      spawn(fn) {
        assert.equal(interval, 120, "only the idle rail listener needs a task");
        idleTasks.push(fn(panelCx));
      },
      timer: { every(ms, fn) {
        assert.equal(interval, undefined, "only one timer owns the scroll handle");
        interval = ms;
        paint = fn;
        return { cancel() { interval = undefined; } };
      } },
    };
    panel.init({}, panelCx);
    panel.render(panelCx);
    props = {};
    const { reader } = panel;
    assert.equal(interval, 16);
    assert.equal(reader.width, 752 * 1.2);
    assert.ok(ids.has("codex-folded"));
    assert.equal(reader.count, reader.plan.rows.length);
    assert.equal(reader.plan.slots.length, 2);
    assert.ok(reader.plan.rows.some(r => r.text === "最后一轮回复"));
    assert.deepEqual(actions.splice(0), ["end"]);
    mod.jump(model.key, mod.items[0], cx);
    paint(panelCx);
    await Promise.resolve();
    assert.equal(railPaints, 1);
    assert.equal(mod.layer.index, 0);
    // Different ranges can center two distant clicks at the same local row.
    mod.layer.first = 27;
    tick(cx);
    assert.equal(mod.layer.activeIndex, 27);
    mod.layer.first = 0;
    tick(cx);
    const before = reads;
    // Coalesce rapid moves and still deliver the last one after scrolling stops.
    now += 16;
    paint(panelCx);
    await Promise.resolve();
    assert.equal(reader.index, 1);
    assert.equal(mod.layer.activeIndex, 0);
    now += 16;
    paint(panelCx);
    await Promise.resolve();
    assert.equal(mod.layer.activeIndex, 1);
    for (let i = 0; i < 60; i++) { now += 16; paint(panelCx); }
    await Promise.resolve();
    assert.equal(railPaints, 2);
    assert.equal(interval, 120);
    y = 0;
    paint(panelCx);
    await Promise.resolve();
    assert.equal(interval, 16, "native scrollbar motion resumes fast tracking");
    assert.equal(mod.layer.activeIndex, 0);
    assert.equal(railPaints, 3);
    assert.equal(reads, before, "rail tracking doesn't scan the composer");
    for (let i = 0; i < 12; i++) { now += 16; paint(panelCx); }
    assert.equal(interval, 120);
    const previous = mod.layer;
    // A resized overlay may still receive one final tick after being replaced.
    previous.view = { reader: { index: 1 } };
    previous.jump = 1;
    now += 32;
    y = 252;
    paint(panelCx);
    await Promise.resolve();
    assert.equal(previous.jump, 1);
    assert.equal(previous.activeIndex, 0);
    assert.equal(railPaints, 3);
    previous.view = panel;
    mod.jump(model.key, mod.items[1], cx);
    await Promise.resolve();
    assert.equal(interval, 16, "a rail jump wakes the overlay without waiting for the idle timer");
    assert.deepEqual(actions.splice(0), [0, "end"]);
    mod.schedule({ ...model, status: "done" }, cx);
    assert.equal(mod.layer.view.reader, reader);
    assert.deepEqual(actions, []);
    const oldMonitor = tick;
    mod.schedule({ ...model, status: "working" }, cx);
    panel.close();
    await listener;
    await Promise.all(idleTasks);
    assert.equal(interval, undefined);
    const closed = reads;
    oldMonitor(cx);
    assert.equal(reads, closed);
    assert.equal(previous.wakeRail, null);
    assert.equal(railPaints, 3, "an already signalled update cannot redraw a closed layer");
    assert.equal(tick, null);
    assert.deepEqual(actions.splice(0), ["close"]);
    split = true;
    start();
    assert.deepEqual(actions, []);
    split = false;
    found = false;
    start();
    fire(cx);
    await settle();
    assert.deepEqual(actions.splice(0), ["snapshot"]);
    assert.equal(mod.layer, null);
    start();
    mod.reset("another");
    assert.deepEqual(actions, []);
  }
});

test("late or failed layout never covers a changed Codex screen", async () => {
  for (const change of ["scroll", "selection", "working", "turn", "tab", "failed", "empty"]) {
    const screen = partialScreen(), { cx, settle } = events();
    const here = { ...focus, tab: "tab" };
    const full = { ...pane, scroll: null, cwd: "/project", title: "Demo", status: "idle" };
    const term = { address: "t1", turn: 0 };
    const model = turns.target(here, [full], [term]);
    let finish;
    const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
      ...turns, focused: () => here, panes: () => [full], terminals: () => [term],
      settings: () => ({}), terminalRows: (_id, i, n) => read(screen)(i, n),
      transcriptLines: () => new Promise(resolve => { finish = resolve; }),
    });
    mod.fit = () => assert.fail("stale overlay for " + change);
    mod.layer = { ...here, id: "t1", width: 850 };
    mod.attach(model, { thread, items: projected }, cx);
    if (change === "scroll") screen[12] = row(turns.BACK_TO_BOTTOM);
    if (change === "selection") here.selection = true;
    if (change === "working") full.status = "working";
    if (change === "turn") term.turn++;
    if (change === "tab") mod.reset("other");
    if (change === "failed") finish(Promise.reject(Error("interrupted")));
    else finish({ rows: change === "empty" ? [] : [{ text: "old" }] });
    await settle();
    assert.equal(mod.layer, null, change);
  }
});

test("a long transcript is folded from the newest row to the first before any scrolling", async () => {
  const entries = Array.from({ length: 500 }, (_, i) => ({
    ordinal: i, text: "问题 " + i, answer: "回答 " + i, work: recent[0],
  }));
  const base = await turns.transcriptLines(entries, 96, async () => true);
  const plan = turns.visibleTranscript(base, new Map());
  let count = 0;
  for (let end = plan.rows.length; end > 0; end -= 25) {
    for (const line of plan.rows.slice(Math.max(0, end - 25), end).reverse()) {
      if (line.key) assert.equal(line.key, "work-" + (499 - count++));
    }
  }
  assert.equal(count, 500);
});

test("one snapshot provides the initial viewport, older replies and the full prompt index", async () => {
  const calls = [];
  const { codexHistory, codexRange } = functionsFrom(new URL("../mods/loopy-timeline/codex.js", import.meta.url), {
    ...turns, appHome: () => "/test", settings: () => ({ wsl: true }), readTextFile: async () => "reader",
    async exec(_cmd, args) {
      const mode = args.slice(7);
      calls.push(mode);
      return { code: 0, stdout: JSON.stringify(mode[0] === "snapshot"
        ? { prompts: projected, items: projected.slice(1), cache: projected.slice(0, 1) } : projected.slice(0, 1)) };
    },
  }, ["codexHistory", "codexRange"]);
  const data = await codexHistory({ thread, cwd: "/work" }, () => true, false, 36);
  assert.equal(data.prompts.length, 2);
  assert.equal(data.items.length, 1);
  assert.equal(data.cache[0].answer, projected[0].answer);
  await codexRange(thread, "/work", 1, 12);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["snapshot", "12"], ["range", "1", "12"]]);
});

test("only a WSL launch includes a shell PID in the existing snapshot call", async () => {
  for (const wsl of [null, "Ubuntu"]) {
    const calls = [];
    const { codexHistory } = functionsFrom(new URL("../mods/loopy-timeline/codex.js", import.meta.url), {
      ...turns, appHome: () => "/test", settings: () => ({ wsl }), app: () => ({ platform: "linux" }),
      readTextFile: async () => "reader", async exec(_cmd, args) {
        calls.push(args.slice(7));
        return { code: 0, stdout: JSON.stringify({ prompts: projected, items: projected }) };
      },
    }, ["codexHistory"]);
    await codexHistory({ thread, cwd: "/work", shellPid: 120 }, () => true, false, 36);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [wsl ? ["resume", "12", "120"] : ["snapshot", "12"]]);
  }
});

test("a resume hint needs explicit local UUID arguments and never parses shell text", () => {
  const here = { ...pane, cwd: "/work", status: null };
  const check = argv => turns.resumeHint(focus, [here], [{ address: "t1", argv, turn: 0 }]);
  const argv = ["/bin/bash", "-lic", '"$@"', "/bin/bash", "/usr/bin/codex", "resume", thread];
  assert.deepEqual(check(argv), { id: "t1", thread, cwd: "/work", turn: 0 });
  assert.equal(check(["codex.exe", "resume", thread]).thread, thread);
  assert.equal(check(["bash", "-c", "codex resume " + thread]), null);
  assert.equal(check(["other", "resume", thread]), null);
  assert.equal(check(["codex", "resume", "--last"]), null);
  assert.equal(check(["codex", "--no-alt-screen", "resume", thread]), null);
  assert.equal(turns.resumeHint({ ...focus, shown: "remote/t1" }, [here], [{ address: "t1", argv }]), null);
  here.status = "working";
  assert.equal(check(argv), null);
});

test("only a foreground local Codex resume can start before the first idle report", () => {
  const full = { ...pane, cwd: "/work", scroll: null, status: null };
  const fg = { name: "codex", cwd: "/work", argv: ["codex", "resume", thread] };
  const term = { address: "t1", turn: 0, argv: fg.argv, foreground: fg };
  const canStart = (p = {}, t = {}) => turns.target(focus, [{ ...full, ...p }], [{ ...term, ...t }]).resuming;
  assert.equal(canStart(), true);
  for (const status of ["working", "blocked", "done", "idle"]) assert.equal(canStart({ status }), false);
  assert.equal(canStart({ scroll }), false);
  assert.equal(canStart({}, { turn: 1 }), false);
  for (const change of [{ name: "bash" }, { argv: undefined }, { cwd: null },
    { argv: ["codex", "resume", "--last"] }, { argv: [...fg.argv, "--no-alt-screen"] }]) {
    assert.equal(canStart({}, { foreground: { ...fg, ...change } }), false);
  }
});

test("WSL can confirm only the original launch while Herdr has no foreground report", () => {
  const here = { ...focus, tab: "a" };
  const full = { pane: "p", terminal: "t1", cwd: "/work", title: "Demo", status: null };
  const argv = ["codex", "--no-daemon", "resume", thread];
  const term = { address: "t1", turn: 0, created_ms: Date.now() - 200, pid: 120, argv };
  const hint = turns.resumeHint(here, [full], [term]);
  assert.equal(hint.shellPid, 120);
  const warm = { ...hint, foregroundPid: 140 };
  const model = (p, t, f) => turns.target({ ...here, ...f }, [{ ...full, ...p }], [{ ...term, ...t }], warm);
  assert.equal(turns.target(here, [full], [term], hint), null);
  const early = model();
  assert.equal(early.resuming, true);
  const foreground = { pid: 140, name: "codex", cwd: "/work", argv };
  assert.equal(model({ status: "idle" }, { foreground }).key, early.key);
  assert.notEqual(model({}, { foreground: { ...foreground, pid: 150 } }).key, early.key);
  for (const t of [{ pid: 130 }, { turn: 1 }, { argv: ["codex", "resume", other] }, { report: {} },
    { created_ms: term.created_ms + 1 }, { foreground: { name: "bash" } }]) assert.equal(model({}, t), null);
  for (const p of [{ status: "working" }, { cwd: "/other" }, { scroll }]) assert.equal(model(p), null);
  assert.equal(model({}, {}, { tab: "b" }), null);
  assert.equal(model({}, {}, { selection: true }), null);
  assert.equal(model({ app: "pi" }).agent, "pi");
  for (const created_ms of [undefined, Date.now() - 10000, Date.now() + 10000])
    assert.equal(turns.resumeHint(here, [full], [{ ...term, created_ms }]).shellPid, undefined);
});

test("a verified WSL page starts wrapping immediately but only covers matching native history", async () => {
  for (const mode of ["ok", "draft", "selection", "stale", "pending", "denied", "other"]) {
    const here = { ...focus, tab: "a" };
    const full = { pane: "p", terminal: "t1", cwd: "/work", title: "Demo", status: null };
    const argv = ["codex", "resume", thread];
    const term = { address: "t1", turn: 0, created_ms: Date.now() - 50, pid: 120, argv };
    const { cx, settle } = events();
    const screen = partialScreen();
    let reads = 0, opened = 0;
    const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
      ...turns, props: () => ({}), checking: () => false, focused: () => here, settings: () => ({}),
      panes: () => [full], terminals: () => [term], terminalRows: (_id, i, n) => read(screen)(i, n),
      async codexHistory(session) {
        reads++;
        assert.equal(session.shellPid, 120);
        if (mode === "selection") here.selection = true;
        if (mode === "pending") mod.preload(null, cx);
        if (mode === "draft") screen[17] = row("  enter to submit");
        if (mode === "stale") screen[9] = row("▸ Worked for 1s • 09:32");
        return { thread: mode === "other" ? other : thread, items: projected, prompts: projected,
          foregroundPid: mode === "denied" ? null : 140 };
      },
    });
    mod.fit = () => {
      mod.layer.width = 850;
      if (mod.layer.base && !mod.layer.visible) { mod.layer.visible = true; opened++; }
    };
    cx.timer.after = (_ms, fire) => { fire(cx); return { cancel() {} }; };
    cx.timer.every = () => ({ cancel() {} });
    mod.preload(turns.resumeHint(here, [full], [term]), cx);
    await settle();
    assert.equal(reads, 1);
    assert.equal(opened, mode === "ok" ? 1 : 0, mode);
    if (mode !== "ok") continue;
    const initial = mod.layer;
    full.status = "idle";
    term.foreground = { name: "codex", cwd: "/work", pid: 140, argv };
    const live = turns.target(here, [full], [term]);
    assert.equal(live.key, mod.key);
    mod.schedule(live, cx);
    await settle();
    assert.equal(mod.layer, initial);
    assert.equal(reads, 1);
    assert.equal(opened, 1);
    assert.equal(mod.warm, null);
  }
});

test("a resume reads just the marker while waiting and verifies the complete new screen once", () => {
  const screen = partialScreen(), probe = {}, calls = [];
  const sample = (i, n) => { calls.push([i, n]); return read(screen)(i, n); };
  screen[3] = row("  Resuming session…");
  assert.equal(turns.codexFrame(sample, projected, probe), null);
  assert.equal(turns.codexFrame(sample, projected, probe), null);
  screen[3] = row("• 上一轮回复");
  screen[12] = row(turns.BACK_TO_BOTTOM);
  assert.equal(turns.codexFrame(sample, projected, probe), false);
  assert.deepEqual(calls, [[0, 128], [3, 1], [3, 1], [0, 128]]);
});

test("a refresh racing the preload timer starts exactly one local reader", async () => {
  const job = { id: "t1", turn: 0, cwd: "/work", thread };
  let start, reads = 0;
  const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, terminalRows: () => ({ total: 34 }),
    codexHistory: async () => ({ thread, items: projected, reads: ++reads }),
  });
  mod.preload(job, { timer: { after(_ms, fn) { start = fn; } } });
  const first = mod.snapshot({ ...job, codex: job }, () => true, 34);
  start();
  assert.equal((await first).reads, 1);
  assert.equal(reads, 1);
});

test("an overlapping read is single-use and belongs to this terminal, directory, thread and turn", async () => {
  const job = { id: "t1", turn: 0, cwd: "/work", thread };
  const pane = { ...job, codex: job };
  for (const change of [{}, { id: "t2" }, { cwd: "/next" }, { thread: other }, { turn: 1 }, { expired: true }]) {
    const { cx } = events();
    cx.timer.after = (_ms, fn) => fn(cx);
    let reads = 0;
    const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
      ...turns, terminalRows: () => ({ total: 34 }),
      codexHistory: async session => ({ thread: session.thread, items: projected, reads: ++reads }),
    });
    mod.preload(job, cx);
    mod.preload(job, cx);
    if (change.expired) mod.warm.at -= 10000;
    const current = { ...pane, ...change, codex: { ...job, ...change } };
    const history = await mod.snapshot(current, () => true, 34);
    assert.equal(history.reads, Object.keys(change).length ? 2 : 1);
    assert.equal(history.thread, current.codex.thread);
    await mod.snapshot(current, () => true, 34);
    assert.equal(reads, history.reads + 1);
  }
});

test("an explicit resume validates the screen before idle and keeps the same layer through idle", async () => {
  const here = { ...focus, tab: "a" };
  for (const mode of ["early", "pending", "short", "stale", "scroll", "working", "selection"]) {
    const full = { ...pane, tab: "a", scroll: null, cwd: "/work", title: "Demo", status: null };
    const foreground = { name: "codex", cwd: "/work", argv: ["codex", "resume", thread] };
    const term = { address: "t1", turn: 0, foreground };
    const model = () => turns.target(here, [full], [term]);
    const screen = partialScreen();
    const ready = screen[3];
    screen[3] = row("Resuming session…");
    const { cx, settle } = events();
    let reads = 0, opened = 0, timer, release;
    const data = { thread, prompts: projected, items: projected, native: mode === "short", eventCount: 8 };
    const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
      ...turns, props: () => ({}), checking: () => false, focused: () => here,
      panes: () => [full], terminals: () => [term], settings: () => ({}),
      terminalRows: (_id, i, n) => read(screen)(i, n),
      async codexHistory(_session, live) {
        reads++;
        if (mode === "pending") await new Promise(resolve => { release = resolve; });
        return live() ? data : null;
      },
    });
    mod.fit = () => {
      mod.layer.width = 850;
      if (mod.layer.base && !mod.layer.visible) {
        mod.layer.visible = true;
        opened++;
      }
    };
    cx.timer.after = (_ms, f) => { timer = f; return { cancel() {} }; };
    cx.timer.every = () => ({ cancel() {} });
    cx.sleep = async () => {
      assert.equal(opened, 0);
      screen[3] = ready;
      if (mode === "short") screen[5] = row("▸ " + recent[1].label);
      if (mode === "stale") screen[9] = row("▸ Worked for 5s • 11:27");
      if (mode === "scroll") screen[12] = row(turns.BACK_TO_BOTTOM);
      if (mode === "working") full.status = "working";
      if (mode === "selection") here.selection = true;
    };
    mod.reset(model().key);
    mod.preload(turns.resumeHint(here, [full], [term]), cx);
    mod.schedule(model(), cx);
    timer(cx);
    if (mode === "pending") {
      full.status = "idle";
      mod.schedule(model(), cx);
      release();
    }
    await settle();
    delete here.selection;
    assert.equal(reads, 1, mode);
    if (mode === "early" || mode === "pending") {
      const layer = mod.layer;
      assert.equal(opened, 1);
      layer.index = 0;
      full.status = "idle";
      mod.schedule(model(), cx);
      assert.equal(mod.layer, layer);
      assert.equal(layer.index, 0);
      assert.equal(mod.warm, null);
      assert.equal(reads, 1);
      full.status = "working";
      mod.schedule(model(), cx);
      assert.equal(mod.layer, null);
    } else {
      assert.equal(opened, 0, mode);
      assert.equal(mod.layer, null, mode);
      assert.equal(!!mod.native, mode === "short", mode);
    }
  }
});

test("a verified short thread stays native until an explicit jump, then returns without injecting keys", async () => {
  const here = { ...focus, tab: "a" }, full = { ...pane, scroll: null, tab: "a", title: "Demo", status: "idle", cwd: "/work" };
  const term = { address: "t1", turn: 0, foreground: { name: "codex", argv: ["codex", "resume", thread] } };
  const model = turns.target(here, [full], [term]);
  const screen = partialScreen();
  screen[5] = row("▸ " + recent[1].label);
  screen[0] = row("");
  const { cx, settle } = events();
  cx.timer.every = () => ({ cancel() {} });
  const actions = [];
  const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, focused: () => here, panes: () => [full], terminals: () => [term],
    settings: () => ({}), terminalRows: (_id, i, n) => read(screen)(i, n),
    run(name) { assert.fail(name); },
  });
  mod.reset(model.key);
  mod.fit = () => {
    mod.layer.width = 800;
    if (mod.layer.base) actions.push(mod.layer.index);
  };
  mod.items = turns.codexItems(projected, []);
  mod.history = { thread, prompts: projected };
  const snapshot = { ...mod.history, native: true, eventCount: 8, items: projected, cache: [] };
  mod.prepare(model, 18);
  mod.attach(model, snapshot, cx);
  await settle();
  assert.equal(mod.layer, null);
  assert.deepEqual(actions, []);
  mod.jump(model.key, mod.items[0], cx);
  await settle();
  assert.deepEqual(actions, [0]);
  assert.equal(mod.layer.follow, false);
  mod.layer.returnToNative();
  assert.equal(mod.layer, null);
  // A page boundary or a visibly unfolded activity requires the folded reader.
  for (const count of [55, 8]) {
    if (count === 8) screen[5] = row(recent[1].label);
    mod.prepare(model, 18);
    mod.attach(model, { ...snapshot, eventCount: count }, cx);
    await settle();
    assert.equal(mod.layer.index, 1);
    mod.reveal();
  }
});

test("a new answer reuses unchanged folded rows, never stale text, widths or disclosure state", async () => {
  const cache = new Map();
  const wrap = (items, width = 80) => turns.transcriptLines(items, width, async () => true, cache);
  const original = await wrap(projected);
  const extra = { ...projected[0], ordinal: 7 };
  const next = await wrap([...projected, extra]);
  assert.equal(next.rows[next.slots[0]], original.rows[original.slots[0]]);
  assert.equal(next.rows[next.slots[1]], original.rows[original.slots[1]]);
  const changed = await wrap([{ ...extra, answer: "changed", work: { ...recent[1], expandable: false } }]);
  assert.ok(changed.rows.some(row => row.text === "changed"));
  assert.equal(changed.slots.length, 0);
  const narrow = await wrap(projected, 4);
  assert.notEqual(narrow.rows[0], original.rows[0]);
  await wrap(Array.from({ length: 520 }, (_, ordinal) => ({ ...extra, ordinal })));
  assert.ok(cache.size <= 256);
  assert.ok(!cache.has(0));
});

async function pagedReader(viewRows = 11) {
  const { cx, settle } = events();
  const all = Array.from({ length: 500 }, (_, i) => ({
    text: "问题 " + i, answer: "回复 " + i, work: recent[0], ordinal: 2 * i,
  }));
  const tail = all.slice(-12), cache = new Map(), columns = 96;
  const session = {
    embedded: true, thread, cwd: "/work", prompts: all.map(({ ordinal, text }) => ({ ordinal, text })),
    first: all.length - tail.length, items: tail, tail, index: tail.length - 1, cache, columns,
    base: await turns.transcriptLines(tail, columns, async () => true, cache), height: viewRows * 18,
  };
  const ids = new Map(), el = testElements(ids), calls = [], wrapped = [];
  let extent, y, tick, read = (a, b) => all.slice(a / 2, b / 2 + 1);
  const handle = {
    viewport_size: () => ({ height: session.height }), content_size: () => ({ height: extent }),
    offset: () => ({ y }), scroll_to_bottom() { y = extent - session.height; },
    scroll_to_item(i) { y = Math.max(0, Math.min(extent - session.height, (i - Math.floor((viewRows - 1) / 2)) * 18)); },
  };
  const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url), {
    ...turns, div: el, h_flex: el, Scrollbar: { vertical: el }, VirtualListScrollHandle: { new: () => handle },
    v_virtual_list: el, settings: () => ({}),
    transcriptLines(items, ...args) {
      wrapped.push(items.length);
      return turns.transcriptLines(items, ...args);
    },
    codexRange: async (_thread, _cwd, a, b) => { calls.push([a, b]); return read(a, b); },
  }, ["Transcript"]);
  cx.timer.every = (_ms, fn) => { tick = () => fn(cx); return { cancel() {} }; };
  const reader = new Transcript({ focus_handle: () => ({}) });
  reader.open(session, cx);
  reader.width = (columns + 3) * 10 + 24;
  function render() {
    extent = reader.plan.rows.length * 18;
    reader.lines({}, 10, 18, 1, cx);
  }
  render();
  return { reader, session, calls, wrapped, ids, cx, settle, render, tick, all, setRead(fn) { read = fn; },
    wheel(row) { y = row * 18; tick(); }, jump(i) { session.jump = i; tick(); } };
}

test("an idle reader slows offset checks and a move samples each dimension once", async () => {
  const { reader, tick, wheel, session, all, jump } = await pagedReader();
  session.buffer = all;
  const counts = {};
  for (const name of ["viewport_size", "content_size", "offset"]) {
    const native = reader.scroll[name];
    counts[name] = 0;
    reader.scroll[name] = () => { counts[name]++; return native(); };
  }
  for (let time = 0; time + reader.interval <= 60000;) {
    time += reader.interval;
    tick();
  }
  assert.equal(reader.interval, 120);
  assert.deepEqual(counts, { viewport_size: 1, content_size: 1, offset: 511 });
  wheel(20);
  assert.equal(reader.interval, 16);
  assert.deepEqual(counts, { viewport_size: 2, content_size: 2, offset: 512 });
  jump(session.first + 1);
  assert.equal(reader.index, 1);
});

test("high frequency wheels share one measurement per tick and can retry at a stationary edge", async () => {
  const { reader, ids, session, cx, wheel, tick, calls, settle, setRead } = await pagedReader();
  session.grid = { columns: session.columns + 2, height: 18 };
  wheel(70);
  reader.render({}, () => {}, cx);
  const gesture = ids.get("codex-folded").on_scroll_wheel;
  for (let i = 0; i < 12; i++) tick();
  assert.equal(reader.interval, 120);
  let reads = 0, redraws = 0;
  cx.notify = () => redraws++;
  for (const name of ["viewport_size", "content_size", "offset"]) {
    const native = reader.scroll[name];
    reader.scroll[name] = () => { reads++; return native(); };
  }
  for (let i = 0; i < 8; i++) gesture({}, cx);
  assert.equal(reader.interval, 16);
  assert.equal(reads, 0);
  wheel(56);
  assert.equal(reads, 3);
  assert.equal(reader.index, turns.promptAt(reader.plan.starts, 56));
  assert.equal(redraws, 0);
  setRead(() => null);
  wheel(0);
  await settle();
  tick();
  assert.equal(calls.length, 1);
  gesture({}, cx);
  tick();
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], calls[0][0]);
});

test("a partial buffer does not start an external read just for opening at the bottom", async () => {
  const { session, reader, all, calls, tick, wheel, settle } = await pagedReader(24);
  session.buffer = all.slice(467);
  tick();
  await settle();
  assert.deepEqual(calls, []);
  wheel(reader.count - 25);
  await settle();
  assert.deepEqual(calls, [[928, 932]]);
});

test("prefetch looks five screens ahead for a missing prefix and only reads uncached turns", async () => {
  for (const cached of [0, 1, 12, 21, 23, 24]) {
    const { session, all, calls, wheel, render, settle } = await pagedReader();
    session.buffer = all.slice(session.first - cached);
    wheel(56); // Just beyond five screens.
    assert.deepEqual(calls, []);
    wheel(55);
    await settle();
    if (cached === 24) {
      assert.equal(session.first, 488);
      wheel(22); // A complete cached page can wait until two screens.
      await settle();
      assert.deepEqual(calls, []);
    } else {
      assert.deepEqual(calls, [[928, (487 - cached) * 2]]);
    }
    render();
    assert.equal(session.first, 464);
    assert.deepEqual(session.items, all.slice(464));
  }
});

test("forward paging and distant jumps share the buffer without rereading the overlap", async () => {
  const { session, all, reader, calls, jump, wheel, settle, render } = await pagedReader();
  session.buffer = all.slice(265);
  jump(240); // [228, 252)
  await settle();
  render();
  wheel(reader.count - 11 * 5);
  await settle();
  render();
  assert.deepEqual(calls, [[456, 502], [504, 528]]);
  assert.deepEqual(session.items, all.slice(228, 276));
  wheel(reader.count - 11 * 4);
  await settle();
  assert.equal(session.items.length, 48);
  wheel(reader.count - 11 * 3);
  await settle();
  assert.equal(session.items.length, 72);
  assert.equal(calls.length, 2);
  jump(10);
  await settle();
  render();
  jump(268);
  await settle();
  render();
  assert.deepEqual(calls.at(-1), [512, 528]);
  assert.equal(session.items[reader.index], all[268]);
});

test("a partial page rejects a short read, rollback or stale cache without retrying on idle ticks", async () => {
  for (const problem of ["short", "rollback", "cache"]) {
    const { session, reader, all, calls, wheel, tick, settle, setRead } = await pagedReader();
    const original = reader.plan;
    session.buffer = all.slice(467);
    if (problem === "cache") session.buffer[0] = { ...session.buffer[0], text: "different" };
    if (problem === "short") setRead(() => all.slice(464, 466));
    if (problem === "rollback") setRead(() => all.slice(463, 466));
    wheel(0);
    await settle();
    for (let i = 0; i < 10; i++) tick();
    assert.deepEqual(calls, [[928, 932]]);
    assert.equal(session.first, 488);
    assert.equal(reader.plan, original);
  }
});

async function fullReader(viewRows) {
  const p = await pagedReader(viewRows);
  p.session.buffer = p.session.tail;
  p.jump(240);
  await p.settle();
  p.render();
  for (const row of [1, 2, 3]) {
    p.wheel(row);
    await p.settle();
    p.render();
  }
  assert.equal(p.session.first, 156);
  assert.equal(p.session.items.length, 96);
  return p;
}

test("a fast reversal at either edge loads the latest side without another wheel or parallel reads", async () => {
  for (const down of [true, false]) {
    const { reader, session, all, calls, wheel, tick, settle, render, setRead } = await fullReader();
    const count = calls.length, end = reader.count - 11;
    let release;
    setRead((a, b) => new Promise(resolve => { release = () => resolve(all.slice(a / 2, b / 2 + 1)); }));
    wheel(down ? 0 : end);
    for (const row of [1, 2, 0]) wheel(down ? end - row : row);
    assert.equal(calls.length, count + 1);
    setRead((a, b) => all.slice(a / 2, b / 2 + 1));
    release();
    await settle();
    render();
    for (let i = 0; i < 10; i++) {
      tick();
      await settle();
      render();
    }
    assert.equal(session.first, down ? 180 : 132);
    assert.equal(calls.length, count + 2);
  }
});

test("reversing twice keeps the first read, while a jump or new overlay makes it stale", async () => {
  for (const action of ["return", "jump", "replace"]) {
    const { session, all, calls, reader, jump, wheel, tick, render, setRead, settle } = await fullReader();
    const count = calls.length;
    let release;
    setRead((a, b) => new Promise(resolve => { release = () => resolve(all.slice(a / 2, b / 2 + 1)); }));
    wheel(0);
    wheel(reader.count - 11);
    setRead((a, b) => all.slice(a / 2, b / 2 + 1));
    wheel(1);
    if (action === "jump") jump(499);
    if (action === "replace") session.view = { reader: {} };
    release();
    await settle();
    render();
    tick();
    await settle();
    assert.equal(calls.length, count + 1);
    assert.equal(session.first, { return: 132, jump: 488, replace: 156 }[action]);
  }
});

test("recentering a page in a tall viewport cannot trigger an idle prefetch loop", async () => {
  const { session, calls, wheel, tick, settle, render } = await fullReader(72);
  const count = calls.length;
  for (let i = 0; i < 25; i++) {
    tick();
    await settle();
    render();
  }
  assert.equal(calls.length, count);
  assert.equal(session.first, 156);
  wheel(0);
  await settle();
  assert.equal(session.first, 132);
});

test("adjacent pages only wrap incoming turns, including after eviction in either direction", async () => {
  const { reader, session, all, wrapped, wheel, settle, render } = await pagedReader();
  session.cache = undefined;
  for (const item of all.slice(0, session.first)) {
    if (item.ordinal % 6) item.work = null;
  }
  for (const [i, direction] of [-1, -1, -1, -1, -1, 1, 1].entries()) {
    const old = reader.base.rows[reader.base.starts[Math.floor(session.items.length / 2)]];
    wheel(direction < 0 ? 8 + i : reader.count - 11 - i);
    await settle();
    render();
    assert.ok(reader.base.rows.includes(old));
    const full = await turns.transcriptLines(session.items, session.columns, async () => true);
    assert.deepEqual(reader.base.rows, full.rows);
    assert.deepEqual([...reader.base.starts], [...full.starts]);
    assert.deepEqual([...reader.base.slots], [...full.slots]);
  }
  assert.deepEqual(wrapped, [24, 24, 24, 24, 24, 24, 12]); // Last page reaches the tail.
});

test("appending a page below the viewport leaves fractional scrolling untouched", async () => {
  const { reader, session, jump, wheel, settle, render } = await pagedReader();
  jump(225);
  await settle();
  render();
  const first = session.first;
  wheel(reader.count - 11.37);
  const y = reader.scroll.offset().y;
  await settle();
  render();
  assert.equal(session.first, first);
  assert.equal(session.items.length, 48);
  assert.equal(reader.scroll.offset().y, y);
});

test("a late disclosure and a simultaneous page load restore the same line exactly once", async () => {
  for (const distant of [false, true]) {
    const { reader, session, cx, wheel, jump, tick, settle, render } = await pagedReader();
    const { ordinal } = session.items[0];
    const data = "输出".repeat(730);
    const block = await turns.workLines(ordinal, data, session.columns, async () => true);
    let restore;
    cx.timer.after = (_ms, fn) => { restore = fn; return { cancel() { restore = null; } }; };
    wheel(20);
    const before = reader.plan.rows[reader.top()];
    reader.folds.set("work-" + ordinal, { ordinal, open: true, block, data });
    reader.update(cx);
    render();
    assert.ok(restore);
    if (distant) jump(225);
    await settle();
    render();
    restore?.(cx);
    tick();
    await settle();
    render();
    if (distant) assert.equal(session.first + turns.promptAt(reader.plan.starts, reader.top()), 225);
    else assert.equal(reader.plan.rows[reader.top()], before);
    assert.equal(restore, null);
  }
});

test("a cached history needs no subprocess for fast scrolling, distant clicks or return", async () => {
  const { reader, session, all, calls, settle, wheel, render, jump } = await pagedReader();
  session.buffer = all;
  wheel(15);
  await settle();
  render();
  assert.equal(session.first, 464);
  for (const i of [0, 312, 115, 499]) {
    jump(i);
    await settle();
    render();
    assert.equal(session.items[reader.index], all[i]);
  }
  assert.deepEqual(calls, []);
  session.buffer = all.slice(-80);
  jump(25);
  await settle();
  render();
  assert.equal(session.items[reader.index], all[25]);
  assert.deepEqual(calls, [[26, 72]]);
});

test("prepending pages preserves the same message while the reader scrolls during the read", async () => {
  const { reader, session, calls, settle, wheel, render, jump } = await pagedReader();
  wheel(56);
  assert.deepEqual(calls, []);
  wheel(15);
  wheel(9);
  const old = reader.plan.rows[reader.top()];
  await settle();
  render();
  assert.equal(session.first, 464);
  assert.equal(reader.plan.rows[reader.top()], old);
  assert.deepEqual(calls, [[928, 974]]);
  for (let i = 0; i < 6; i++) {
    wheel(8 + i);
    await settle();
    render();
    assert.ok(session.items.length <= 96);
  }
  assert.ok(reader.more());
  const previous = session.first;
  wheel(reader.count - 11);
  await settle();
  render();
  assert.ok(session.first > previous);
  jump(23);
  await settle();
  render();
  assert.equal(session.items[reader.index].ordinal, 46);
  assert.equal(reader.top(), reader.plan.starts[reader.index]);
  jump(200);
  await settle();
  render();
  assert.equal(session.items[reader.index].ordinal, 400);
  assert.equal(reader.top(), reader.plan.starts[reader.index]);
  const pages = calls.length;
  jump(499);
  await settle();
  render();
  assert.equal(calls.length, pages);
  assert.equal(session.items.at(-1).ordinal, 998);
  assert.equal(reader.atBottom(), true);
});

test("late page replies, rolled back ordinals and failures cannot replace the last readable frame", async () => {
  const { session, reader, setRead, settle, jump, all } = await pagedReader();
  const original = reader.plan;
  let release;
  setRead(() => new Promise(resolve => { release = resolve; }));
  jump(12);
  jump(499);
  release(all.slice(0, 24));
  await settle();
  assert.equal(reader.plan, original);
  setRead(() => all.slice(1, 25));
  jump(12);
  await settle();
  assert.equal(reader.plan, original);
  setRead(() => all.slice(0, 24).map(p => ({ ...p, text: p.text + " changed" })));
  jump(12);
  await settle();
  assert.equal(reader.plan, original);
  setRead(() => null);
  jump(12);
  await settle();
  assert.equal(session.first, 488);
  assert.equal(reader.plan, original);
});

test("paging keeps an expanding tool alive and releases it once its turn leaves the window", async () => {
  const { reader, session, cx, settle, wheel, jump, render } = await pagedReader();
  const item = session.items[1], key = "work-" + item.ordinal;
  const fold = { ordinal: item.ordinal, open: true, data: "指令输出".repeat(2500) };
  reader.folds.set(key, fold);
  reader.update(cx);
  wheel(15);
  await settle();
  render();
  assert.ok(fold.block?.rows.length > 50);
  assert.equal(fold.wrapping, null);
  assert.ok(reader.plan.rows.some(r => r.text?.includes("指令输出")));
  jump(10);
  await settle();
  assert.equal(reader.folds.size, 0);
});

test("a moving sidebar wraps the visible Codex history only at the last width", async () => {
  const { reader, session, cx, settle, render, wrapped } = await pagedReader();
  const plan = reader.plan, waits = [];
  cx.sleep = ms => ms ? new Promise(resolve => waits.push(resolve)) : Promise.resolve();
  for (let i = 0; i < 28; i++) {
    reader.width = 804 - i * 10;
    render();
    assert.equal(reader.plan, plan);
    assert.equal(waits.length, i + 1);
    if (i) waits[i - 1]();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(wrapped, []);
  }
  waits.at(-1)();
  await settle();
  assert.deepEqual(wrapped, [session.items.length]);
  assert.equal(session.columns, 48);
  reader.width += 30;
  render();
  reader.close();
  waits.at(-1)();
  await settle();
  assert.equal(wrapped.length, 1);
});

test("a resize keeps the answer on screen and restores its text position at the new width", async () => {
  const { reader, session, cx, settle, render } = await pagedReader();
  session.items[5].answer = "abcdefghij".repeat(500);
  reader.base = reader.plan = await turns.transcriptLines(session.items, 96, async () => true);
  render();
  reader.follow = false;
  reader.scroll.scroll_to_item(reader.plan.starts[5] + 20);
  const before = reader.anchor();
  const old = reader.plan;
  reader.width = 534;
  render();
  assert.equal(reader.plan, old);
  await settle();
  render();
  const after = reader.anchor();
  assert.equal(after.columns, 48);
  assert.equal(after.ordinal, before.ordinal);
  assert.equal(after.chars, before.chars);
  assert.equal(turns.transcriptColumns(752, 8.4, { columns: 87 }), 85);
});

test("the composer may use an empty separator or a horizontal rule above a draft", () => {
  const screen = beginningScreen();
  assert.equal(turns.codexBackVisible(read(screen)), true);
  screen[13] = row("─".repeat(160));
  screen[14] = row("› 草稿");
  assert.equal(turns.codexBackVisible(read(screen)), true);
  screen[13] = row("not the input separator");
  assert.equal(turns.codexBackVisible(read(screen)), false);
});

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

test("without a verified idle snapshot Codex stays native until a prompt click", async () => {
  const full = { ...pane, scroll: null, app: "codex", cwd: "/work/My project" };
  const here = { ...focus, space: "s" };
  const calls = [], { cx, settle } = events();
  const prompts = [{ ordinal: 3, text: "第一条" }, { ordinal: 9, text: "第二条" }];
  const thread = "aaaad100-0001-4432-b121-123456780000";
  const model = turns.target(here, [full], []);
  assert.equal(model.agent, "codex");
  assert.notEqual(model.key, turns.target(here, [pane], []).key);
  let timer, historyReads = 0, replyReads = 0, screenReads = 0;
  let screen = lines(34);
  cx.timer.after = (_ms, f) => { timer = f; return { cancel() { timer = null; } }; };
  cx.stop_propagation = () => {};
  const ids = new Map(), el = testElements(ids);
  const mod = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => here, panes: () => [full], terminals: () => [],
    checking: () => false, run: (name, args) => calls.push([name, args.child ?? args.keys ?? args.pane]),
    theme: () => ({}), settings: () => ({}), div: el, h_flex: el, v_flex: el, Popup: { new: el },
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
  assert.equal(ids.get("timeline-rail")?.on_click, undefined);
  full.title = "示例 | My project";
  mod.render(cx);
  timer(cx);
  await settle();
  mod.render(cx);
  assert.equal(historyReads, 1);
  assert.deepEqual(positions(mod), [[null, "第一条"], [null, "第二条"]]);
  const rail = ids.get("timeline-rail");
  const click = index => {
    rail.on_mouse_down({ local_position: { y: 35 + (index ? 4 : -4) }, bounds: { height: 70 } }, cx);
    rail.on_click({}, cx);
  };
  rail.on_hover(true, cx);
  assert.equal(replyReads, 0);
  assert.equal(screenReads, 0);
  assert.deepEqual(calls, []);
  click(1);
  await settle();
  assert.equal(replyReads, 0);
  assert.deepEqual(calls.splice(0), [["pane.focus", "p"]]);
  screen = codexScreen();
  click(1);
  assert.deepEqual(calls.splice(0), [["pane.focus", "p"], ["terminal.send_key", "ctrl-end"]]);
  click(0);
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
    codexTranscript: async () => prompts,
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

test("Pi publishes its current conversation separately from the local pipe token", async () => {
  const source = readFileSync(new URL("../pi/loopy-timeline.js", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace("export function timeline", "function timeline")
    .replace("export default function (pi)", "function extension(pi)");
  let info, serial = 0;
  const hooks = {};
  runInNewContext(source + "\nextension(pi);", {
    pi: { on(name, cb) { hooks[name] = cb; } },
    process: { env: { HC_TERMINAL_ID: "t1" }, pid: 321 },
    homedir: () => "/fake", join: (...parts) => parts.join("/"), randomUUID: () => "nonce" + (++serial),
    createServer: () => ({ unref() {}, on() {}, listen(path, done) { done(); }, close() {} }),
    mkdirSync() {}, renameSync() {}, writeFileSync(path, body) { info = body; },
    readFileSync: () => info, unlinkSync() { info = undefined; },
  });
  for (const value of ["thread-1", "thread-2", undefined, "/not-an-id"]) {
    await hooks.session_start({}, { hasUI: true, ui: { setWidget(name, make) { make?.({}); } },
      sessionManager: { getSessionId: () => value } });
    const row = JSON.parse(info);
    assert.equal(row.conversationId, value?.startsWith("thread") ? value : undefined);
    assert.equal(row.session, "nonce" + serial);
  }
  hooks.session_shutdown();
  assert.equal(info, undefined);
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
    checking: () => false, settings: () => ({}), appHome: () => "/app", readTextFile: async path => {
      assert.equal(path, "/app/mods/loopy-timeline/pi-client.cjs");
      return "client";
    },
    async exec(name, args) {
      calls.push([name, ...args]);
      const request = JSON.parse(args.at(-1));
      return online ? { code: 0, stdout: JSON.stringify(piTimeline(tui, "A", request)) } : { code: 1 };
    },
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

test("WSL Pi resolves Node on first use, caches per distro and never replays a failed jump", async () => {
  const calls = [], reads = [];
  let wsl = "Ubuntu", missing = false;
  const path = "/home/test user/.nvm/versions/node/v24.15.0/bin/node";
  const pane = turns.target(focus, [piPane], []);
  const { piSnapshot } = functionsFrom(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, View: class {}, focused: () => focus, panes: () => [piPane], terminals: () => [],
    settings: () => ({ wsl }), appHome: () => "/app",
    readTextFile: async file => {
      reads.push(file);
      return file.endsWith("/node.sh") ? "loopy_node=example\n" : "client";
    },
    async exec(name, args) {
      calls.push([name, ...args]);
      if (missing) throw Error("not found");
      const prefix = name === "/bin/sh" ? path + "\n" : "";
      return { code: 0, stdout: prefix + JSON.stringify({ mode: "fullscreen", items: [] }) };
    },
  }, ["piSnapshot"]);
  const request = { move: "quoted $x ' ;" };
  const read = () => piSnapshot(pane, request, () => true);
  assert.equal((await read()).mode, "fullscreen");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(-5), ["-e", "client", "t1", "0", JSON.stringify(request)]);
  assert.ok(!calls[0][2].includes(request.move));
  await read();
  missing = true;
  assert.match((await read()).error, /Node.js/);
  assert.deepEqual(calls.map(c => c[0]), ["/bin/sh", path, path]);
  missing = false;
  await read();
  wsl = "Other";
  await read();
  wsl = null;
  await read();
  assert.deepEqual(calls.slice(3).map(c => c[0]), ["/bin/sh", "/bin/sh", "node"]);
  assert.deepEqual(reads, ["/app/mods/loopy-timeline/pi-client.cjs", "/app/mods/loopy-timeline/node.sh"]);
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

test("Claude hover is lazy, leaving cancels a read, and a rail click hides the preview", async () => {
  const ids = new Map(), actions = [], { cx, settle } = events();
  let timer, reads = 0;
  cx.timer.after = (_ms, fn) => { timer = fn; return { cancel() { timer = null; } }; };
  cx.stop_propagation = () => {};
  const element = testElements(ids);
  const rows = lines(200);
  rows[8] = row("❯ Plan");
  rows[151] = row("❯ Review");
  const timeline = view(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, props: () => ({}), focused: () => focus, panes: () => [{ ...pane, app: "claude" }], terminals: () => [],
    checking: () => false, run: (name, arg) => actions.push([name, arg.lines ?? arg.to]),
    div: element, h_flex: element, v_flex: element, theme: () => ({}), settings: () => ({}),
    Popup: { new: element },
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
  const event = { local_position: { y: 39 }, bounds: { height: 70 } };
  ids.get("timeline-rail").on_mouse_move(event, cx);
  timeline.render();
  assert.equal(ids.get("timeline-question").text, "Reading history…");
  timer(cx);
  await settle();
  timeline.render();
  assert.equal(ids.get("timeline-question").text, "Review");
  ids.get("timeline-rail").on_mouse_down(event, cx);
  ids.get("timeline-rail").on_click({}, cx);
  ids.clear();
  timeline.render();
  assert.equal(ids.has("timeline-preview"), false);
  assert.deepEqual(actions, [["terminal.scroll", 50]]);
  timeline.jump(timeline.key, null, cx);
  assert.deepEqual(actions[1], ["terminal.scroll", "bottom"]);
});

const thread = "11111111-2222-3333-4444-555555555555";
const other = "22222222-2222-3333-4444-555555555555";
const namedPane = { ...pane, title: "⠋ 修复时间轴 | loopy", cwd: "/home/loopy", status: "working" };

test("the Codex resume picker can change projects without changing the shell's working directory", () => {
  const shell = { ...namedPane, scroll: null, cwd: "/root" };
  const pick = (name, cwd) => turns.target(focus, [shell], [{
    address: "t1", cwd: shell.cwd, foreground: { name, cwd, argv: ["codex", "resume"] },
  }]);
  const resumed = pick("codex", "/home/loopy");
  assert.equal(resumed.codex.cwd, "/home/loopy");
  assert.equal(resumed.codex.thread, null);
  assert.equal(turns.codexThread(resumed.codex, JSON.stringify({ id: thread, thread_name: "修复时间轴" })), thread);
  assert.notEqual(pick("codex", "/root").key, resumed.key);
  assert.equal(pick("pwsh.exe", "/other").codex.cwd, "/root");
  assert.equal(pick("codex.exe", "C:\\projects\\app").codex.cwd, "C:\\projects\\app");
});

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
});

test("the centered rail fits the pane and caps the number of visible turns at 50", () => {
  for (const count of [1, 49, 50, 51, 124, 233, 2000]) {
    assert.equal(turns.railSize(count, 1350).ticks, Math.min(count, 50));
  }
  assert.equal(turns.railSize(233, 736).ticks, 50);
  assert.equal(turns.railStart(233, 50, -1), 183);
  assert.equal(turns.railStart(233, 50, 0), 0);
  assert.equal(turns.railStart(233, 50, 117), 92);
  assert.equal(turns.railStart(233, 50, 232), 183);
  assert.equal(turns.railStart(233, 50, 232, 0), 0);
  assert.equal(turns.railSize(233, 70).ticks, 2);
  const { ticks, gap } = turns.railSize(2000, 240);
  assert.equal(gap + 2, 10);
  assert.ok(ticks * (gap + 2) <= 240 - 96);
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
    theme: () => ({}), div: () => el, h_flex: () => el, v_flex: () => el,
    run: (k, a) => eventsSent.push([k, a.lines ?? a.child]),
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

test("fixed-width lines keep exact boundaries and mixed lines preserve whole graphemes", async () => {
  const wrap = async (answer, columns) => {
    const { rows } = await turns.transcriptLines([{ text: "?", answer }], columns, async () => true);
    return rows.filter(r => !r.prompt && r.text).map(r => r.text);
  };
  assert.deepEqual(await wrap("## **abcde**fghij\r\n\tz", 5), ["abcde", "fghij", "    z"]);
  assert.deepEqual(await wrap("甲乙、丙丁。", 5), ["甲乙", "、丙", "丁。"]);
  assert.deepEqual(await wrap("甲乙。", 1), ["甲", "乙", "。"]);
  assert.deepEqual(await wrap("a甲b乙ce\u0301👩‍💻丁🇹🇼", 4), ["a甲b", "乙ce\u0301", "👩‍💻丁", "🇹🇼"]);
  for (const answer of ["abcdef", "甲乙。"]) {
    const items = [{ text: "?", answer: answer.repeat(5000) }];
    assert.equal(await turns.transcriptLines(items, 77, async () => false), null);
  }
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
    offset: () => ({ y: 0 }),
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

async function foldedReader(load, host = {}) {
  const { cx, settle } = events(), timers = new Set(), moves = [];
  let click, rowKey, offset = 0, reads = 0;
  const el = new Proxy({}, { get: (_, name) => arg => {
    if (name === "on_item_click") click = arg;
    return el;
  } });
  const handle = {
    content_size: () => ({ height: 0 }), viewport_size: () => ({ height: 180 }),
    offset: () => ({ y: offset }), scroll_to_item: i => moves.push(i),
    scroll_to_bottom: () => moves.push("bottom"),
  };
  const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url), {
    ...turns, codexWork: load, settings: () => ({}), ...host,
    VirtualListScrollHandle: { new: () => handle }, Scrollbar: { vertical: () => el },
    div: () => el, h_flex: () => el, svg: () => el, v_virtual_list(id, count, height, key, render) {
      rowKey = key;
      render({ start: 0, end: count });
      return el;
    },
  }, ["Transcript"]);
  cx.timer.after = (_ms, fn) => { timers.add(fn); return { cancel: () => timers.delete(fn) }; };
  cx.timer.every = () => ({ cancel() {} });
  const reader = new Transcript({ focus_handle: () => ({ focus() {} }) });
  const items = [1, 6, 11].map(ordinal => ({
    ordinal, text: "继续", work: { label: "Worked for 12s", expandable: ordinal !== 11 },
    get answer() { reads++; return "最终答案 " + ordinal; },
  }));
  const render = () => reader.lines({}, 10, 20, 1, cx);
  const flush = async () => {
    await settle();
    render();
    for (const fn of timers) fn(cx);
    timers.clear();
  };
  reader.open({ items, thread, cwd: "/project", index: 0 }, cx);
  reader.width = 860;
  render();
  await flush();
  moves.length = 0;
  return { reader, cx, moves, render, flush, reads: () => reads, top: row => { offset = 20 * row; },
    click: row => click(rowKey(row), cx), text: () => reader.plan.rows.map(r => r.text).join(" ") };
}

test("a small edit in a WSL work page opens without another process and stays folded until clicked", async () => {
  const calls = [];
  const { codexWork } = functionsFrom(new URL("../mods/loopy-timeline/codex.js", import.meta.url), {
    appHome: () => "/app", settings: () => ({ wsl: "Ubuntu" }), readTextFile: async () => "reader",
    exec: async (_, args) => {
      calls.push(args.slice(-2));
      return { code: 0, stdout: JSON.stringify([{ text: "Edited a.js", tool: true, detail: 8, patch: "a.js\n+data" }]) };
    },
  }, ["codexWork"]);
  const { reader, click, flush, text } = await foldedReader(codexWork);
  click(reader.plan.slots[1]);
  await flush();
  assert.match(text(), /Edited a.js/);
  assert.doesNotMatch(text(), /\+data/);
  click(reader.plan.slots[2]);
  await flush();
  assert.match(text(), /\+data/);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["work-page", "6"]]);
});

test("WSL activity opens one reader on demand, falls back per click and closes with its view", async () => {
  const calls = [], fallback = [];
  const settings = () => ({ wsl: "Ubuntu" });
  const { codexWork } = functionsFrom(new URL("../mods/loopy-timeline/codex.js", import.meta.url), {
    appHome: () => "/app", settings, readTextFile: async () => "reader",
    exec: async (_, args) => {
      fallback.push(Array.from(args.slice(-3)));
      return { code: 0, stdout: JSON.stringify("result") };
    },
  }, ["codexWork"]);
  let active = 0;
  class ReadChannel {
    constructor(timeout) { assert.equal(timeout, 4000); active++; }
    close() { active--; }
    async read(cx, scope, cwd, startup, ids) {
      calls.push([JSON.parse(scope), cwd, Array.from(startup), Array.from(ids)]);
      if (ids.length === 1) return [{ text: "Ran echo", tool: true, detail: 8 }];
      return undefined;
    }
  }
  const { reader, click, flush, text } = await foldedReader(codexWork, { settings, ReadChannel });
  assert.equal(active, 0);
  click(reader.plan.slots[1]);
  await flush();
  assert.equal(active, 1);
  assert.match(text(), /Ran echo/);
  assert.deepEqual(fallback, []);
  click(reader.plan.slots[2]);
  await flush();
  assert.match(text(), /result/);
  assert.deepEqual(fallback, [["work", "6", "8"]]);
  const scope = [["Ubuntu", thread, "/project"], undefined, ["timeline", thread, "/project"]];
  assert.deepEqual(calls, [[...scope, ["6"]], [...scope, ["6", "8"]]]);
  reader.close();
  assert.equal(active, 0);
});

test("Worked for expands just the selected turn and tool, keeping the header and answer in place", async () => {
  const calls = [];
  const f = await foldedReader(async (thread, cwd, ordinal, detail, channel) => {
    assert.equal(channel, null);
    calls.push([thread, cwd, ordinal, detail]);
    return detail == null ? [{ text: "进度" }, { text: "Ran echo", tool: true, detail: 8 }] : "## raw **output**";
  });
  const { reader, click, cx, flush, text, moves } = f;
  const base = reader.plan, button = base.slots[1];
  assert.equal(base.slots.length, 2);
  assert.match(text(), /Worked for 12s +最终答案 6.*最终答案 11 +Worked for 12s/);
  f.top(button - 2);
  click(base.rows.length - 2); // timing only
  assert.deepEqual(calls, []);
  click(button);
  await flush();
  assert.deepEqual(calls, [[thread, "/project", 6, undefined]]);
  assert.match(text(), /进度 Ran echo +最终答案 6/);
  assert.equal(reader.plan.starts[2], base.starts[2] + 3);
  assert.equal(reader.plan.slots[1], button);
  assert.equal(reader.top(), button - 2);
  click(reader.plan.slots[2]);
  await flush();
  assert.deepEqual(calls[1], [thread, "/project", 6, 8]);
  assert.ok(text().includes("## raw **output**"));
  click(button);
  await flush();
  assert.doesNotMatch(text(), /进度|Ran echo|output/);
  assert.deepEqual(reader.plan.starts, base.starts);
  assert.equal(f.reads(), 3);
  assert.deepEqual(moves, []);
  reader.key("enter", cx);
  await flush();
  assert.equal(calls.length, 2);
  assert.ok(text().includes("## raw **output**"));
  reader.width = 440;
  f.render();
  await flush();
  assert.equal(calls.length, 2);
  assert.match(text(), /进度 Ran echo/);
  reader.close();
  assert.equal(reader.folds.size, 0);
});

test("late activity cannot reopen a closed fold, jump to an old turn or enter another thread", async () => {
  let resolve, requests = 0;
  const f = await foldedReader(() => { requests++; return new Promise(r => { resolve = r; }); });
  const { reader, click, flush, text, cx } = f;
  const [a, b] = reader.plan.slots;
  click(a);
  click(a);
  resolve([{ text: "old" }]);
  await flush();
  assert.doesNotMatch(text(), /old/);
  click(a);
  await flush();
  assert.equal(requests, 1);
  assert.match(text(), /old/);
  click(a);
  await flush();
  click(b);
  reader.seek(2, cx);
  const newer = { ...reader.session, thread: "other", index: 2 };
  reader.open(newer, cx);
  f.render();
  resolve([{ text: "stale" }]);
  await flush();
  assert.equal(reader.index, 2);
  assert.equal(reader.folds.size, 0);
  assert.doesNotMatch(text(), /old|stale/);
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
    theme: () => ({}), div: () => el, h_flex: () => el, v_flex: () => el,
    run: (name, arg) => sent.push([name, arg.child ?? arg.lines ?? arg.to ?? arg.pane]),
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

test("a retained inline Codex turn with tools opens interactive history instead of inert rows", async () => {
  const { cx, settle } = events(), actions = [];
  const prompts = [{ ordinal: 12, text: "检查", foldable: true }];
  const el = new Proxy({}, { get: () => () => el });
  let transcript = false;
  const { Timeline } = functionsFrom(new URL("../mods/loopy-timeline/main.js", import.meta.url), {
    ...turns, View: class {}, props: () => ({ transcript }), focused: () => focus,
    panes: () => [namedPane], terminals: () => [], checking: () => false, theme: () => ({}),
    codexTranscript: async () => [{ ...prompts[0], answer: "done", work: { expandable: true } }],
    terminalRows: () => assert.fail("an inert timestamp is not a fold target"),
    run: (name, args) => actions.push([name, args.child]),
    div: () => el, h_flex: () => el, svg: () => el,
    Transcript: class {
      open(session) { this.session = session; }
      seek(index) { this.index = index; }
      render() { return el; }
    },
  }, ["Timeline"]);
  const rail = new Timeline(), reader = new Timeline();
  rail.init();
  rail.reset(turns.target(focus, [namedPane], []).key);
  rail.items = turns.codexItems(prompts, [{ text: "检查", row: 91 }]);
  rail.history = { thread, prompts };
  rail.jump(rail.key, rail.items[0], cx);
  await settle();
  transcript = true;
  reader.init();
  reader.rail = () => el;
  reader.render(cx);
  assert.equal(reader.reader.session.thread, thread);
  reader.jump(reader.key, reader.items[0], cx);
  assert.equal(reader.reader.index, 0);
  assert.deepEqual(actions, [["layout.select", "codex-history"]]);
});

test("the rail maps every adjacent tick to a consecutive slot and ignores outer padding", () => {
  assert.equal(turns.railIndex(0, 420, 0), -1);
  assert.equal(turns.railIndex(1, 420, 0), 0);
  assert.equal(turns.railIndex(3, 420, -6), 0);
  assert.equal(turns.railIndex(3, 420, 2), 1);
  assert.equal(turns.railIndex(3, 420, 11), 2);
  assert.equal(turns.railIndex(3, 420, 14), 2);
  assert.equal(turns.railIndex(3, 420, 15), -1);
  assert.equal(turns.railIndex(3, 420, NaN), -1);
  const { ticks, gap } = turns.railSize(2000, 420);
  const end = (ticks - 1) / 2 * (gap + 2);
  assert.equal(turns.railIndex(2000, 420, -end), 0);
  assert.equal(turns.railIndex(2000, 420, end), ticks - 1);
  for (let i = 0; i < ticks; i++) {
    assert.equal(turns.railIndex(2000, 420, -end + i * (gap + 2)), i);
  }
});

function testElements(ids) {
  return function element() {
    const handlers = {};
    const el = new Proxy({}, { get: (_, k) => (a, b) => {
      if (k === "id") ids.set(a, handlers);
      if (k === "children") handlers.count = a.length;
      if (["top", "right", "w", "h", "opacity"].includes(k)) handlers[k] = a;
      if (k === "transition") handlers.transition = a;
      if (k === "when" && a) b(el);
      if (k === "child" && typeof a === "string") handlers.text = a;
      if (k === "line_height" || k === "max_h" || k === "font_semibold") handlers[k] = a ?? true;
      if (k.startsWith("on_")) handlers[k] = k === "on_mouse_down" ? b : a;
      return el;
    } });
    return el;
  };
}

test("Codex wheel speed follows the terminal without changing the row grid or intercepting wheel events", () => {
  const { cx } = events(), element = testElements(new Map());
  const prefs = { terminal_scroll_speed: 0.9 };
  let rowHeight, textLine, wheelLine;
  function measured(record) {
    const el = new Proxy({}, { get: (_, key) => value => {
      if (key === "line_height") record(value);
      if (key === "on_scroll_wheel") assert.fail("let GPUI handle the list's scroll");
      return el;
    } });
    return el;
  }
  const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url), {
    ...turns, settings: () => prefs, div: element, v_flex: element, Scrollbar: { vertical: element },
    h_flex: () => measured(line => { textLine = line; }),
    v_virtual_list(_id, _count, height, _key, render) {
      rowHeight = height;
      render({ start: 0, end: 1 });
      return measured(line => { wheelLine = line; });
    },
  }, ["Transcript"]);
  const reader = Object.assign(Object.create(Transcript.prototype), {
    width: 700, count: 1, follow: true, reflow() {},
    session: { items: [{ ordinal: 0 }] }, plan: { rows: [{ text: "测试" }], starts: [0] },
  });
  const scroll = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url))).options.loopy_scroll;
  const defaultSpeed = Math.fround(scroll.set[scroll.default].root.terminal_scroll_speed);
  const presets = Object.values(scroll.set).map(value => Math.fround(value.root.terminal_scroll_speed));
  for (const embedded of [true, false]) {
    reader.session.embedded = embedded;
    reader.session.grid = embedded ? { columns: 80, height: 18.5 } : null;
    const step = embedded ? 18.5 : 18;
    for (const speed of [...presets, 1.4, undefined]) {
      prefs.terminal_scroll_speed = speed;
      reader.render({}, () => {}, cx);
      assert.equal(wheelLine, (step * (speed ?? 1)).toFixed(2) + "px");
      if (speed === Math.fround(2 / 3) && step === 18) assert.equal(wheelLine, "12.00px");
      if (speed === defaultSpeed) assert.ok(Math.abs(parseFloat(wheelLine) * 3 - step) < 0.02);
      assert.equal(rowHeight, step);
      assert.equal(textLine, step + "px");
    }
  }
});

test("a jump near the last prompt shows real rows and only scrolling down to the end returns live", async () => {
  const { cx, settle } = events(), ids = new Map(), element = testElements(ids);
  const timers = new Set();
  let track, extent = 0, offset = 0, exits = 0;
  const height = 530.4;
  const scroll = {
    offset: () => ({ y: offset }), viewport_size: () => ({ height }), content_size: () => ({ height: extent }),
    scroll_to_bottom() { offset = extent - height; },
  };
  const { Transcript } = functionsFrom(new URL("../mods/loopy-timeline/transcript.js", import.meta.url), {
    ...turns, VirtualListScrollHandle: { new: () => scroll }, Scrollbar: { vertical: element }, settings: () => ({}),
    div: element, h_flex: element, v_flex: element, svg: element,
    codexWork: async () => [{ text: "检查中" }],
    v_virtual_list(id, count, step) { extent = count * step; return element(); },
  }, ["Transcript"]);
  cx.timer.every = (_ms, fn) => { track = fn; return { cancel() {} }; };
  cx.timer.after = (_ms, fn) => { timers.add(fn); return { cancel: () => timers.delete(fn) }; };
  const reader = new Transcript({ focus_handle: () => ({ focus() {} }) });
  const items = Array.from({ length: 141 }, (_, ordinal) => ({
    ordinal, text: "问题 " + ordinal, answer: "回复", work: { label: "Worked for 1m", expandable: true },
  }));
  reader.open({ items, index: 139 }, cx);
  reader.width = 1100;
  const render = () => reader.render({}, () => exits++, cx);
  const wheel = y => ids.get("codex-history").on_scroll_wheel({ delta: { y } }, cx);
  render();
  await settle();
  render();
  assert.equal(reader.count, reader.plan.rows.length);
  assert.equal(extent, reader.plan.rows.length * 18);
  wheel(-63); // Still awaiting the first measured layout.
  for (const fn of timers) fn(cx);
  track(cx);
  assert.equal(offset + height, extent);
  assert.ok(reader.top() < reader.plan.starts[139]);
  assert.equal(reader.index, 139);
  const fold = reader.plan.rows[reader.plan.slots[139]].key;
  for (const open of [true, false]) {
    reader.toggle(fold, cx);
    await settle();
    render();
    track(cx);
    assert.equal(reader.index, 139);
    assert.equal(reader.atBottom(), !open);
  }
  wheel(63);
  offset -= 60;
  track(cx);
  assert.equal(reader.index, turns.promptAt(reader.plan.starts, reader.top()));
  wheel(-15);
  assert.equal(exits, 0);
  offset = extent - height - 0.4; // GPUI rounds to device pixels.
  wheel(-63);
  assert.equal(exits, 1);
  reader.key("pagedown", cx, () => exits++);
  assert.equal(exits, 2);
});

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
  reader.render({}, () => exits++, cx);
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
  const { cx, settle } = events(), queue = new Set(), ids = new Map(), actions = [], popups = [];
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
    div: element, h_flex: element, v_flex: element,
    Popup: { new(id, line) { popups.push({ id, line }); return element(); } },
    run: (action, arg) => actions.push([action, arg.child ?? arg.lines ?? arg.to]),
    ...extra,
  });
  timeline.init();
  timeline.reset(turns.target(focus, extra.panes?.() ?? [namedPane], []).key);
  timeline.items = items;
  timeline.cache = { total: 200, items };
  timeline.render();
  cx.stop_propagation = () => {};
  // Keep the fixture's original five mouse positions centered at index 2.
  const event = (index, pressed_button) => ({
    pressed_button, local_position: { x: 5, y: timeline.height + (index - 2) * 20 },
    bounds: { height: timeline.height * 2, width: 16 },
  });
  const move = (index, pressed) => ids.get("timeline-rail").on_mouse_move(event(index, pressed), cx);
  const down = index => ids.get("timeline-rail").on_mouse_down(event(index, "left"), cx);
  const click = () => ids.get("timeline-rail").on_click({}, cx);
  const wheel = (index, lines, pixels = 0) => ids.get("timeline-rail").on_scroll_wheel({
    ...event(index), delta_lines: lines == null ? undefined : { y: lines }, delta: { y: pixels },
  }, cx);
  const preview = (at = 3) => {
    ids.clear();
    popups.length = 0;
    timeline.rail({}, turns.target(focus, extra.panes?.() ?? [namedPane], []), at, cx);
    const question = ids.get("timeline-question");
    assert.equal(popups.length, question ? 1 : 0);
    return question?.text;
  };
  const answer = () => ids.get("timeline-answer")?.text;
  const fire = () => {
    assert.equal(queue.size, 1);
    const [timer] = queue;
    queue.delete(timer);
    timer.fn(cx);
  };
  return { timeline, queue, actions, preview, answer, move, down, click, wheel, ids, settle, fire, cx };
}

test("the rail shows one passive question, with no list, and only jumps on a completed click", () => {
  const { timeline, queue, actions, preview, move, down, click, ids, cx, fire } = hoverFixture();
  assert.equal(preview(), undefined);
  move(1);
  move(1);
  assert.equal(preview(), "Question 1");
  move(4);
  assert.equal(preview(), "Question 4");
  assert.equal(queue.size, 0);
  for (const id of ["timeline-panel", "timeline-choices", "timeline-list", "timeline-latest"])
    assert.equal(ids.has(id), false);
  assert.equal(ids.get("timeline-preview").on_click, undefined);
  assert.equal(ids.get("timeline-preview").on_scroll_wheel, undefined);
  assert.equal(typeof ids.get("timeline-surface").on_scroll_wheel, "function");
  move(5);
  assert.equal(preview(), undefined);
  down(4);
  move(2, "left");
  click();
  down(3);
  ids.get("timeline-rail").on_hover(false, cx);
  fire();
  assert.equal(preview(), undefined);
  click();
  down(2);
  assert.deepEqual(actions, []);
  click();
  assert.deepEqual(actions, [["terminal.scroll", -31]]);
  assert.equal(timeline.dismissed, true);
  assert.equal(preview(), undefined);
});

test("a wheel event after a jump can restore the preview without another mouse move", () => {
  const { timeline, preview, move, wheel, down, click, actions } = hoverFixture();
  move(2);
  down(2);
  click();
  assert.equal(preview(), undefined);
  wheel(2, 3);
  assert.equal(preview(), "Question 2");
  assert.equal(timeline.dismissed, false);
  assert.deepEqual(actions, [["terminal.scroll", -31]]);
});

test("extended ticks follow the pointer after scrolling while the card stays passive", () => {
  const { timeline, ids, preview, move, wheel, down, click, cx } = hoverFixture();
  timeline.items = Array.from({ length: 233 }, (_, row) => ({ row, text: String(row + 1) }));
  timeline.height = 736;
  const jumps = [];
  timeline.jump = (_key, item) => jumps.push(item.row + 1);
  preview(232);
  move(2 - 10.5);
  wheel(2 - 10.5, 3);
  assert.equal(preview(232), "195");
  down(2 - 10.5);
  ids.get("timeline-surface").on_hover(true, cx);
  ids.get("timeline-rail").on_hover(false, cx);
  click();
  const event = dy => ({ local_position: { y: 70 + dy * 2 }, bounds: { height: 140 } });
  ids.get("timeline-marks").on_mouse_move(event(10), cx);
  assert.equal(preview(232), "196");
  assert.equal(ids.get("timeline-preview").on_mouse_move, undefined);
  assert.deepEqual(jumps, []);
  ids.get("timeline-marks").on_mouse_down(event(0), cx);
  ids.get("timeline-marks").on_click({}, cx);
  assert.deepEqual(jumps, [196]);
});

test("scrolling moves the whole range and clicking selects the visible turn", () => {
  const { timeline, preview, move, down, click, wheel, cx } = hoverFixture();
  const items = timeline.items = Array.from({ length: 2000 }, (_, row) => ({ row, text: "第 " + row + " 条\n继续" }));
  const jumps = [];
  timeline.jump = (_key, item) => jumps.push(item);
  let stopped = 0;
  cx.stop_propagation = () => stopped++;
  const i = 1000;
  preview(i);
  move(2);
  assert.equal(preview(), "第 " + i + " 条 继续");
  wheel(2, 3, 60);
  move(2);
  assert.equal(preview(), "第 " + (i - 3) + " 条 继续");
  wheel(2, null, -12);
  assert.equal(preview(), "第 " + (i - 3) + " 条 继续");
  wheel(2, null, -8);
  assert.equal(preview(), "第 " + (i - 2) + " 条 继续");
  assert.equal(stopped, 3);
  down(2);
  wheel(2, -3);
  click();
  assert.equal(preview(), "第 " + (i + 1) + " 条 继续");
  assert.deepEqual(jumps, []);
  down(2);
  click();
  assert.deepEqual(jumps, [items[i + 1]]);
  move(3);
  assert.equal(preview(), "第 " + (i + 2) + " 条 继续");
});

test("all resting ticks share one size and pitch, including the active turn and window edges", () => {
  const { timeline, ids, preview, wheel, cx, fire } = hoverFixture();
  timeline.items = Array.from({ length: 233 }, (_, row) => ({ row, text: String(row + 1) }));
  timeline.height = 736;
  const check = first => {
    preview(117);
    assert.equal(timeline.railFirst, first);
    for (let i = 0; i < 50; i++) {
      const tick = ids.get("timeline-turn-" + (first + i));
      assert.deepEqual([tick.w, tick.h, tick.right, tick.top], [6, 2, 1, 9 + 10 * i]);
      assert.equal(tick.opacity, first + i === 117 ? 1 : 0.42);
    }
  };
  check(92);
  wheel(2, 3);
  ids.get("timeline-rail").on_hover(false, cx);
  fire();
  check(89);
});

test("scrolling from the middle moves the marks under a stationary pointer and stops at each end", () => {
  const { timeline, ids, preview, move, wheel, actions, queue, cx, fire } = hoverFixture();
  timeline.items = Array.from({ length: 233 }, (_, row) => ({ row, text: String(row + 1) }));
  timeline.height = 736;
  preview(232);
  move(2);
  assert.equal(preview(232), "209");
  const top = ids.get("timeline-turn-188").top;
  wheel(2, 3);
  assert.equal(preview(232), "206");
  assert.equal(timeline.railFirst, 180);
  assert.equal(ids.get("timeline-turn-188").top, top + 30);
  assert.equal(ids.get("timeline-turn-188").transition, "top");
  // The card has its own origin. Its wheel event must not reposition the pointer.
  ids.get("timeline-rail").on_hover(false, cx);
  ids.get("timeline-surface").on_hover(true, cx);
  assert.equal(queue.size, 0);
  ids.get("timeline-surface").on_scroll_wheel({ local_position: { y: 2 }, delta_lines: { y: 3 } }, cx);
  assert.equal(preview(232), "203");
  wheel(2, 999);
  wheel(2, 3);
  assert.equal(preview(232), "26");
  assert.equal(timeline.railFirst, 0);
  ids.get("timeline-surface").on_hover(false, cx);
  fire();
  assert.equal(preview(232), undefined);
  assert.equal(timeline.railFirst, 0);
  move(2 - 24.5);
  assert.equal(preview(232), "1");
  ids.get("timeline-rail").on_hover(false, cx);
  fire();
  preview(100);
  assert.equal(timeline.railFirst, 75);
  move(2);
  wheel(2, -999);
  wheel(2, -3);
  assert.equal(preview(100), "209");
  assert.equal(timeline.railFirst, 183);
  assert.deepEqual(actions, []);
});

test("all 233 turns occupy their own tick, even after scrolling and moving to an adjacent tick", () => {
  const { timeline, ids, preview, move, down, click, wheel, actions, cx, fire } = hoverFixture();
  timeline.items = Array.from({ length: 233 }, (_, row) => ({ row, text: String(row + 1) }));
  timeline.height = 736;
  const jumps = [];
  timeline.jump = (_key, item) => jumps.push(item.row + 1);
  const top = 2 - 24.5;
  const seen = new Set();
  assert.equal(preview(232), undefined);
  assert.equal(ids.get("timeline-rail").count, 50);
  assert.equal(timeline.railFirst, 183);
  for (let slot = 0; slot < 50; slot++) {
    move(top + slot);
    const text = preview(232);
    assert.equal(Number(text), 184 + slot);
    seen.add(text);
  }
  move(top);
  for (let i = 183; i > 0; i--) {
    wheel(top, 1);
    const text = preview(232);
    assert.equal(Number(text), i);
    assert.equal(timeline.railFirst, i - 1);
    seen.add(text);
  }
  assert.equal(seen.size, 233);
  wheel(top, 1);
  assert.equal(preview(232), "1");
  wheel(top, -1);
  move(top + 1); // The next event can arrive before the next paint.
  assert.equal(preview(232), "3");
  assert.deepEqual(actions, []);
  assert.deepEqual(jumps, []);
  down(top + 1);
  click();
  assert.deepEqual(jumps, [3]);
  ids.get("timeline-rail").on_hover(false, cx);
  fire();
  preview(117);
  assert.equal(timeline.railFirst, 92);
  move(2);
  assert.equal(preview(117), "118");
  assert.equal(preview(232), "118"); // Output cannot move the held window.
  ids.get("timeline-rail").on_hover(false, cx);
  fire();
  preview(232);
  assert.equal(timeline.railFirst, 183);
});

test("resizing and prepending older rows preserve the preview in a scrolled window", async () => {
  const claude = { ...pane, app: "claude" };
  const { timeline, move, wheel, preview, down, click, actions, cx, settle, ids } = hoverFixture({
    panes: () => [claude], home: () => "/mock", readTextFile: async () => null,
    scan: async () => ({
      total: 200, items: [{ row: 0, text: "Same" }, ...timeline.items.map(item => ({ ...item }))],
    }),
  });
  timeline.items = Array.from({ length: 100 }, (_, i) => ({ row: i + 1, text: "Same" }));
  timeline.height = 736;
  preview(99);
  move(2);
  wheel(2, 1);
  preview(99);
  assert.equal(timeline.railFirst, 49);
  assert.equal(timeline.items[timeline.previewIndex()].row, 75);
  down(2);
  timeline.refresh(turns.target(focus, [claude], []), cx);
  await settle();
  preview(100);
  assert.equal(timeline.railFirst, 50);
  click();
  assert.deepEqual(actions, []);
  ids.get("timeline").on_size_change({ height: 480 }, cx);
  preview(100);
  assert.equal(timeline.items[timeline.previewIndex()].row, 75);
  const jumps = [];
  timeline.jump = (_key, item) => jumps.push(item.row);
  down(2);
  click();
  assert.deepEqual(jumps, [75]);
  timeline.reset("another terminal");
  assert.equal(timeline.railFirst, null);
  assert.equal(timeline.previewIndex(), -1);
});

test("a short timeline cannot scroll or change selection by wheel and never jumps to replaced rows", () => {
  const { timeline, actions, preview, move, down, click, wheel, ids, cx, fire } = hoverFixture();
  move(0);
  wheel(0, 3);
  assert.equal(preview(), "Question 0");
  move(4);
  wheel(4, -3);
  assert.equal(preview(), "Question 4");
  wheel(4, 1);
  assert.equal(preview(), "Question 4");
  wheel(4, null, 120);
  assert.equal(preview(), "Question 4");
  ids.get("timeline-rail").on_hover(false, cx);
  fire();
  assert.equal(preview(), undefined);
  move(4);
  assert.equal(preview(), "Question 4");
  down(4);
  timeline.items = timeline.items.map(item => ({ ...item }));
  click();
  assert.deepEqual(actions, []);
});

test("prepending older prompts keeps the selected duplicate and its click target", async () => {
  const claude = { ...pane, app: "claude" };
  const { timeline, move, wheel, preview, down, click, actions, cx, settle } = hoverFixture({
    panes: () => [claude], home: () => "/mock", readTextFile: async () => null,
    scan: async () => ({
      total: 200, items: [{ row: 1, text: "Question 1" }, ...timeline.items.map(item => ({ ...item }))],
    }),
  });
  move(1);
  wheel(1, 3);
  assert.equal(preview(), "Question 1");
  timeline.refresh(turns.target(focus, [claude], []), cx);
  await settle();
  assert.equal(timeline.items.length, 6);
  assert.equal(preview(), "Question 1");
  assert.deepEqual(actions, []);
  down(1);
  click();
  assert.deepEqual(actions, [["terminal.scroll", -51]]);
});

test("hover expands just the pointed tick and its neighbors at a fixed pitch", () => {
  const lines = [];
  function element() {
    const box = {};
    const el = new Proxy({}, { get: (_, k) => value => {
      if (k === "absolute") lines.push(box);
      if (k === "w" || k === "h" || k === "top") box[k] = value;
      return el;
    } });
    return el;
  }
  const { timeline } = hoverFixture({ div: element });
  lines.length = 0;
  timeline.highlight({}, 8, 3, 16, 10, element());
  assert.deepEqual(lines.map(line => line.w), [10, 14, 20, 26, 20, 14, 10]);
  assert.deepEqual(lines.map(line => line.top), [-30, -20, -10, 0, 10, 20, 30]);
  assert.ok(lines.every(line => line.h === 2));
  lines.length = 0;
  timeline.highlight({}, 0, 3, 3, 10, element());
  assert.deepEqual(lines.map(line => line.w), [26, 20, 14]);
});

test("one bold question has at most two lines of its own reply across native, paged and inline history", () => {
  const { timeline, move, preview, answer, ids, queue, actions } = hoverFixture();
  const prompts = timeline.items.map((_, i) => ({ text: "继续", ordinal: i * 7 }));
  const turnsWithAnswers = prompts.map((p, i) => ({ ...p, answer: i === 2 ? "" : "## 第 **" + i + "** 条\n[文档](url)" }));
  timeline.history = { thread, prompts };
  timeline.items = turns.codexItems(prompts, []);
  timeline.native = { prompts, items: turnsWithAnswers.slice(-2), cache: turnsWithAnswers.slice(0, -2) };
  move(1);
  assert.equal(preview(), "继续");
  assert.equal(answer(), "第 1 条 文档");
  assert.equal(ids.get("timeline-question").font_semibold, true);
  assert.equal(ids.get("timeline-question").line_height, "19px");
  assert.equal(ids.get("timeline-answer").line_height, "20px");
  assert.equal(ids.get("timeline-answer").max_h, 40);
  move(4);
  preview();
  assert.equal(answer(), "第 4 条 文档");
  timeline.native = null;
  timeline.layer = { prompts, items: turnsWithAnswers.slice(0, 2), first: 0, buffer: turnsWithAnswers.slice(2) };
  for (const i of [0, 1, 2, 3]) {
    move(i);
    preview();
    assert.equal(answer(), i === 2 ? undefined : "第 " + i + " 条 文档");
  }
  timeline.layer = null;
  timeline.items = turnsWithAnswers;
  move(0);
  preview();
  assert.equal(answer(), "第 0 条 文档");
  assert.equal(queue.size, 0);
  assert.deepEqual(actions, []);
});

test("a stationary uncached preview reads one ordinal and ignores late, replaced and foreign answers", async () => {
  const reads = [];
  let resolve;
  const { timeline, move, preview, answer, fire, settle, queue, actions, ids, cx } = hoverFixture({
    codexRange(...args) {
      reads.push(args);
      return new Promise(done => { resolve = done; });
    },
  });
  const prompts = timeline.items.map(({ text }, i) => ({ text, ordinal: 10 * i }));
  timeline.history = { thread, prompts };
  timeline.items = turns.codexItems(prompts, []);
  move(0);
  preview();
  move(1);
  preview();
  assert.equal(reads.length, 0);
  assert.equal(queue.size, 1);
  fire();
  assert.deepEqual(reads, [[thread, namedPane.cwd, 10, 10]]);
  move(2);
  preview();
  assert.equal(queue.size, 0);
  resolve([{ ...prompts[1], answer: "stale" }]);
  await settle();
  assert.equal(preview(), "Question 2");
  assert.equal(answer(), undefined);
  fire();
  resolve([{ ...prompts[2], text: "replaced", answer: "other" }]);
  await settle();
  preview();
  assert.equal(answer(), undefined);
  move(3);
  preview();
  ids.get("timeline-rail").on_hover(false, cx);
  ids.get("timeline-surface").on_hover(true, cx);
  assert.equal([...queue][0].ms, 220);
  fire();
  resolve([{ ...prompts[3], answer: "Just **this** turn" }]);
  await settle();
  preview();
  assert.equal(answer(), "Just this turn");
  ids.get("timeline-rail").on_hover(true, cx);
  ids.get("timeline-surface").on_hover(false, cx);
  move(1);
  preview();
  ids.get("timeline-rail").on_hover(false, cx);
  const hide = [...queue].find(timer => timer.ms === 80);
  assert.ok(hide);
  queue.delete(hide);
  hide.fn(cx);
  assert.equal(queue.size, 0);
  move(3);
  preview();
  assert.equal(answer(), "Just this turn");
  assert.equal(queue.size, 0);
  move(4);
  preview();
  fire();
  timeline.reset("new session");
  resolve([{ ...prompts[4], answer: "previous session" }]);
  await settle();
  assert.equal(preview(), undefined);
  assert.deepEqual(actions, []);
});

test("sweeping over older prompts never loads replies or opens history before a click", async () => {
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
  const { timeline, preview, move, settle, cx, ids, fire } = hoverFixture({
    panes: () => [piPane], appHome: () => "/app", readTextFile: async () => "client",
    async exec(_name, args) {
      const request = JSON.parse(args.at(-1));
      requests.push(request);
      return { code: 0, stdout: JSON.stringify(piTimeline(tui, "A", request)) };
    },
  });
  timeline.reset(timeline.key);
  timeline.render();
  ids.get("timeline-rail").on_hover(true, cx);
  move(2);
  assert.equal(preview(), "Reading history…");
  ids.get("timeline-rail").on_hover(false, cx);
  ids.get("timeline-surface").on_hover(true, cx);
  fire();
  await settle();
  assert.deepEqual(requests, [{}]);
  assert.equal(preview(), "再试一次 🐧");
  assert.equal(tui.viewportTop, before);
  assert.equal(timeline.dismissed, false);
});
