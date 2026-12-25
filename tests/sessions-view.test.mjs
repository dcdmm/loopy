import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";

const main = new URL("../mods/loopy-sessions/main.js", import.meta.url);
const reader = new URL("../mods/loopy-sessions/reader.js", import.meta.url);
const message = new URL("../mods/loopy-sessions/message.js", import.meta.url);
const first = { key: "one", id: "first", title: "新的对话", agent: "codex", cwd: "/project", updated: Date.now() };
const second = { ...first, key: "two", agent: "pi", id: "second" };
const result = { rows: [first, second], root: first.cwd };
const pending = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// Step delayed input and double-click handlers without any wall-clock timers.
function fixture(read, storage = new Map(), prepareJump) {
  const { cx, settle } = events();
  cx.stop_propagation = () => {};
  const timers = new Set(), nodes = new Map(), inputEvents = {}, requests = [], launches = [], jumps = [], terminals = [];
  const down = new Map(), sizes = new Map(), moves = new Map(), releases = new Map();
  const labels = [], refresh = new Set(), host = { visible: true }, overlays = [];
  let now = Date.now();
  let hover, over, focused, keyDown;
  cx.focus_handle = () => ({
    focus() { focused = this; },
    release() { if (focused === this) focused = null; },
  });
  let where = { key: "wsl", wsl: "Ubuntu", cwd: first.cwd }, query = "", pick, right, wheel;
  cx.timer.after = (delay, action) => {
    const group = delay >= 500 ? refresh : timers;
    const task = { delay, due: now + delay, action, cancel: () => group.delete(task) };
    group.add(task);
    return task;
  };
  const expire = () => { for (const t of [...timers]) { t.cancel(); t.action(cx); } };
  const elapse = ms => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a.due - b.due)[0];
      if (!next || next.due > end) break;
      now = next.due;
      next.cancel(); next.action(cx);
    }
    now = end;
  };
  const input = { on(name, fn) { inputEvents[name] = fn; }, value: () => query, focus() {}, release() {},
    set_value(text) { query = text; inputEvents.change({}, cx); } };
  function element() {
    let id, focus, open;
    const el = new Proxy({}, { get: (_, method) => (...args) => {
      if (method === "id") id = args[0];
      if (method === "track_focus") focus = args[0];
      if (method === "on_key_down") keyDown = key => {
        if (focus && focus === focused) args[0]({ key }, cx);
      };
      if (method === "when" && args[0]) args[1](el);
      if (method === "on_click") nodes.set(id, args[0]);
      if (method === "open") open = args[0];
      if (method === "on_open_change") nodes.set(id, (_e, cx) => args[0](!open, cx));
      if (method === "on_item_click") pick = args[0];
      if (method === "on_item_secondary_click") right = args[0];
      if (method === "line_height" && id === "session-list") host.wheelLine = args[0];
      if (method === "top" && id === "session-glide") host.glideTop = args[0];
      if (method === "transition" && id === "session-glide") host.motion = args;
      if (method === "on_scroll_wheel" && id === "sessions-viewport") wheel = args[0];
      if (method === "on_mouse_move" && id === "sessions-viewport") hover = args[0];
      if (method === "on_hover" && id === "sessions-viewport") over = args[0];
      if (method === "child" && typeof args[0] === "string") labels.push(args[0]);
      if (method === "on_mouse_down" && args[0] === "left") down.set(id, args[1]);
      if (method === "on_size_change") sizes.set(id, args[0]);
      if (method === "px" && id === "sessions-recent") host.tabPadding = args[0];
      if (method === "on_window_mouse_move") moves.set(id, args[0]);
      if (method === "on_window_mouse_up") releases.set(id, args[1]);
      return el;
    } });
    return el;
  }
  const scroll = { height: 150, offset: () => ({ y: 0 }), viewport_size: () => ({ height: scroll.height + mod.scroll.buffer * 2 }),
    scroll_to_item(index, strategy) { host.reveal = { index, strategy }; }, release() {} };
  const state = { location: () => where, localTerminals: () => terminals.slice() };
  const signals = [];
  const readerHost = { appHome: () => "test", randomUUID: () => "test-marker",
    fs: { async mkdir(path) { signals.push(["create", path]); }, async rmdir(path) { signals.push(["remove", path]); } },
    panes: () => host.panes || [], run: (action, args) => jumps.push([action, { ...args }]) };
  const helpers = functionsFrom(reader, readerHost, ["agents", "agentKey", "reference", "liveRows", "identities", "launch", "searchSignal"]);
  const inbox = functionsFrom(new URL("./inbox.js", main), {
    ...helpers, reports: () => host.agents || [], run: readerHost.run, settings: () => where,
  }, ["actOnReport", "inboxRows", "nextHint", "nextPending", "snapshot"]);
  // Exercise the actual terminal focus guard with the same simulated snapshots as the UI.
  Object.assign(readerHost, state);
  const mod = view(main, {
    ...functionsFrom(new URL("./draft.js", main), {}, ["draftBudget"]),
    ...functionsFrom(new URL("./source.js", main), {
      agents: helpers.agents, v_flex: element, h_flex: element, div: element,
      Editor: { new: element }, EditorState: { new: opts => {
        host.editor = { ...opts, focus() {}, release() { this.released = true; },
          selected_range() { return this.selection; }, set_selected_range(range) { this.selection = range; } };
        return host.editor;
      } },
    }, ["SourceView"]),
    window: () => host, settings: () => host, reportedAgents: () => host.agents || [], openOverlay: spec => overlays.push(spec),
    Date: class extends Date { static now() { return now; } },
    props: () => host.props ?? {}, savedNames: () => host.aliases ?? {}, prepareJump,
    AgentMessage: class { constructor({ overlay }) { this.overlay = overlay; } close() {} },
    ...functionsFrom(new URL("./list-reader.js", main), {}, ["ListReader"]),
    ...functionsFrom(new URL("./delegations.js", main), {}, ["Delegations"]),
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    ...helpers, ...inbox, ...state, ...functionsFrom(message, { agents: helpers.agents }, ["eligible"]), checking: () => false,
    launch: (where, item, result, before) => item.terminal ? helpers.launch(where, item, result, before)
      : result.address ? jumps.push(result.address) : launches.push(item.key),
    read: (_, req) => { requests.push(req); return read?.(req) ?? (req.op === "list" ? result : req.op === "resume" ?
      { ready: true } : { total: 1, messages: [{ role: "user", text: req.id }] }); },
    InputState: { new: () => input }, Input: { new: element }, theme: () => ({}),
    VirtualListScrollHandle: { new: () => scroll }, Scrollbar: { vertical: element }, Popup: { new: element },
    Popover: { new: id => element().id(id) },
    v_virtual_list: (id, n, keyHeight, key, render) => {
      assert.equal(keyHeight.length, n);
      assert.equal(render({ start: 0, end: n }).length, n);
      assert.ok(key(0));
      host.sizes = Array.from(keyHeight);
      host.keys = Array.from({ length: n }, (_, i) => key(i));
      return element().id(id);
    },
    v_flex: element, h_flex: element, div: element, image: element, svg: element,
  });
  mod.init({}, cx);
  const paint = () => {
    keyDown = null; labels.length = 0;
    for (const map of [nodes, down, sizes, moves, releases]) map.clear();
    mod.render(cx);
  };
  const click = (id, count = 1) => { nodes.get(id)({ click_count: count }, cx); paint(); };
  const pointer = y => ({ bounds: { height: scroll.height * 2, width: 500 }, local_position: { x: 70, y: y * 2 } });
  return { mod, paint, click, pick: key => pick(key, cx), expire, elapse, settle, input, requests, jumps, launches, nodes, timers, terminals,
    key(name) { keyDown?.(name); paint(); }, blur() { focused = null; },
    advance(ms) { now += ms; }, submit() { inputEvents.submit({}, cx); },
    move(to) { where = to; }, right(key) { right(key, {}, cx); paint(); },
    labels, hover(y) { over(true, cx); hover(pointer(y), cx); }, leave() { over(false, cx); },
    host, signals, overlays, refresh, tick() {
      assert.equal(refresh.size, 1);
      const [task] = refresh;
      now += task.delay;
      task.cancel(); task.action(cx);
      return task.delay;
    },
    wheel(y, offset, deferred = false, lines) {
      const event = pointer(y);
      if (lines != null) event.delta_lines = { x: 0, y: lines };
      if (deferred) wheel(event, cx);
      scroll.offset = () => ({ y: offset });
      if (!deferred) wheel(event, cx);
    },
    press(y, fromRight) {
      const event = pointer(y + mod.scroll.buffer);
      event.bounds.height += 4 * mod.scroll.buffer;
      if (fromRight != null) event.local_position.x = event.bounds.width - 2 * fromRight;
      down.get("session-glide")(event, cx);
    },
    pressDetails(count) { down.get("session-details")({ click_count: count }, cx); },
    sizeBody(height, width = 300) { sizes.get("session-body")({ height, width }, cx); paint(); },
    grip(y, count = 1) { down.get("session-split")({ position: { y }, click_count: count }, cx); paint(); },
    drag(y, pressed_button = "left") { moves.get("session-split")({ position: { y }, pressed_button }, cx); paint(); },
    drop(y) { releases.get("session-split")({ position: { y } }, cx); paint(); },
    down, moves,
    scrollTo(y) { scroll.offset = () => ({ y }); wheel({}, cx); } };
}

const report = (address, status, app = "codex-cli", space = "app") => ({
  address, status, app, space, space_name: space, title: "Task " + address, seq: 4, since: Date.now() - 125000,
});

test("narrowing Sessions at high zoom leaves the filters accessible without reloading", async () => {
  const f = fixture();
  f.host.zoom = 2;
  f.paint(); await f.settle(); f.paint();
  f.requests.length = 0;
  f.sizeBody(900, 468);
  assert.equal(f.host.tabPadding, 1);
  for (const tab of ["recent", "history", "inbox", "filter"]) assert.ok(f.nodes.has("sessions-" + tab));
  f.sizeBody(900, 588);
  assert.equal(f.host.tabPadding, 3);
  assert.deepEqual(f.requests, []);
});

test("Inbox groups live local agents across projects without loading history, snippets or process identities", async () => {
  const f = fixture();
  f.host.agents = [
    report("t3", "working", "pi-coding-agent"), report("t1", "blocked", "claude-code", "server"),
    report("t4", "idle"), report("elsewhere/t5", "done"), report("t2", "done"),
    { ...report("t6", "error", "custom"), pane_name: "Inspect failure" },
  ];
  f.paint(); await f.settle(); f.paint();
  f.click("sessions-scope"); await f.settle(); f.paint();
  f.requests.length = 0;
  f.click("sessions-inbox");
  const keys = () => Array.from(f.mod.rows, r => r.group || r.terminal.address);
  assert.deepEqual(keys(), ["Needs Attention", "t1", "t6", "New Results", "t2", "Working", "t3"]);
  assert.ok(f.labels.includes("Inspect failure") && f.labels.includes("server · Claude Code · t1"));
  assert.equal(f.mod.rows[0].count, 2);
  assert.equal(f.mod.pendingCount, 3);
  const key = f.mod.rows[1].key;
  f.hover(40); f.expire(); f.paint(); f.press(40); f.pick(key); f.leave();
  assert.deepEqual(f.jumps, [["agent.focus", { terminal: "t1" }]]);
  f.pick("inbox-blocked"); f.paint();
  assert.deepEqual(keys(), ["Needs Attention", "New Results", "t2", "Working", "t3"]);
  f.click("sessions-filter"); f.click("filter-pi");
  assert.deepEqual(keys(), ["Working", "t3"]);
  assert.ok(!f.nodes.has("sessions-next"));
  f.click("sessions-filter"); f.click("filter-null");
  for (const query of ["SERVER", "claude", "Task t1", "t1"]) {
    f.input.set_value(query); f.paint();
    assert.deepEqual(keys(), ["Needs Attention", "t1"]);
  }
  f.input.set_value("Inspect failure"); f.paint(); f.click("sessions-next");
  assert.deepEqual(f.jumps.at(-1), ["agent.focus", { terminal: "t6" }]);
  f.input.set_value(""); f.paint();
  f.scrollTo(0); f.expire(); await f.settle(); f.paint();
  assert.deepEqual(f.requests, []);
  assert.equal(f.refresh.size, 0);
  f.click("sessions-recent"); await f.settle(); f.paint();
  assert.equal(f.mod.recentScope, "project");
  assert.ok(f.nodes.has("sessions-scope"));
  f.mod.close();
});

test("Inbox badge follows results, acknowledgments and filters across tabs without new reads", async () => {
  const f = fixture();
  const waiting = report("t1", "waiting", "pi"), reply = report("t2", "done");
  f.host.agents = [waiting, reply, report("t3", "working"), report("remote/t4", "done")];
  const badge = () => f.labels[f.labels.indexOf("Inbox") + 1];
  f.paint(); await f.settle(); f.paint();
  assert.equal(badge(), "2");
  f.click("sessions-inbox");
  f.right(f.mod.rows[1].key); f.click("inbox-toggle");
  assert.equal(badge(), "1");
  f.click("sessions-history"); await f.settle(); f.paint();
  assert.equal(badge(), "1");
  const count = f.requests.length;
  waiting.seq++; f.paint();
  assert.equal(badge(), "2");
  assert.equal(f.requests.length, count);
  f.click("sessions-filter"); f.click("filter-pi"); await f.settle(); f.paint();
  assert.equal(badge(), "1");
  waiting.status = "working"; f.paint();
  assert.equal(f.mod.pendingCount, 0);
  assert.notEqual(badge(), "0");
  f.mod.close();
});

test("Inbox acknowledges one report only, restores it, and returns new activity without affecting Done or Pin", async () => {
  const storage = new Map(), f = fixture(undefined, storage);
  const waiting = report("t1", "waiting");
  f.host.agents = [waiting];
  f.paint(); await f.settle(); f.click("sessions-inbox");
  const key = f.mod.rows[1].key;
  f.right(key);
  assert.ok(!f.nodes.has("session-toggle") && !f.nodes.has("session-delegate"));
  f.click("inbox-toggle");
  assert.deepEqual(Array.from(f.mod.rows, r => r.group), ["Handled"]);
  assert.ok(!f.nodes.has("sessions-next"));
  f.pick("inbox-handled"); f.paint(); f.right(key);
  assert.ok(f.labels.includes("Return to Inbox"));
  f.click("inbox-toggle");
  assert.equal(f.mod.rows[0].group, "Needs Attention");
  f.right(key); f.click("inbox-toggle");
  f.move({ key: "new", wsl: "Ubuntu", cwd: "/other" }); f.paint();
  assert.equal(f.mod.rows[0].group, "Handled");
  waiting.seq++;
  f.paint();
  assert.equal(f.mod.rows[0].group, "Needs Attention");
  const fresh = f.mod.rows[1].key;
  f.right(fresh);
  waiting.status = "done";
  f.click("inbox-toggle"); f.pick(fresh);
  assert.equal(f.mod.rows[0].group, "New Results", "a late click cannot dismiss a newer result");
  const result = f.mod.rows[1].key;
  f.right(result); f.click("inbox-toggle");
  waiting.since++;
  f.paint();
  assert.equal(f.mod.rows[0].group, "New Results");
  f.right(f.mod.rows[1].key);
  f.host.agents = []; f.paint();
  assert.ok(!f.nodes.has("inbox-toggle") && f.labels.includes("Inbox is empty"));
  assert.deepEqual(f.jumps, []);
  assert.equal(storage.size, 0);
  assert.equal(f.mod.done.size + f.mod.pinned.size, 0);
  f.mod.close();
});

test("Inbox cycles from blocked agents to results, skipping handled reports and ignoring a late history read", async () => {
  const page = pending(), f = fixture(() => page.promise);
  const a = report("t1", "working"), b = report("t2", "done"), c = report("t3", "blocked"), d = report("t4", "blocked");
  f.host.agents = [a, b, c, d];
  f.paint(); f.click("sessions-inbox");
  page.resolve(result); await f.settle(); f.paint();
  assert.equal(f.mod.rows[0].group, "Needs Attention");
  f.click("sessions-next");
  c.focused = true;
  f.click("sessions-next");
  f.right(f.mod.rows[2].key); f.click("inbox-toggle"); f.click("sessions-next");
  b.focused = true; c.focused = false;
  f.click("sessions-next");
  assert.deepEqual(f.jumps.map(([, args]) => args.terminal), ["t3", "t4", "t2", "t3"]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.refresh.size, 0);
  f.mod.close();
});

test("Inbox shortcut works without the sidebar and respects existing shortcuts and chord prefixes", async () => {
  const command = "loopy-sessions.next-attention";
  const helpers = functionsFrom(reader, {}, ["agents", "agentKey"]);
  for (const binding of [null, { keys: "alt-f8", action: "custom" }, { keys: "Alt-F8 a", action: "custom" },
    { keys: "ctrl-shift-i", action: command }]) {
    const installed = [], jumps = [], notices = [], commands = ["focus", "next-attention"];
    let next;
    const reports = [report("t1", "waiting"), report("t2", "done")];
    const host = { ...helpers, globalThis: {}, keys: () => binding ? [binding] : [], settings: () => ({}),
      reports: () => reports,
      run: (_, args) => jumps.push(args.terminal), notify: n => notices.push(n.title),
      nextCommand: () => commands.shift() ?? new Promise(resolve => { next = resolve; }) };
    const inbox = new URL("./inbox.js", main);
    const keys = functionsFrom(inbox, { ...host, bindTerminalPaste: () => false }, ["listenInbox", "nextHint"]);
    const panel = functionsFrom(inbox, { ...host }, ["snapshot", "actOnReport"]);
    panel.actOnReport(panel.snapshot().blocked[0].key, "acknowledge");
    keys.listenInbox({ bind_keys: list => installed.push(...list), spawn: task => task() });
    await new Promise(setImmediate);
    assert.deepEqual(jumps, ["t2"]);
    assert.equal(installed.length, binding ? 0 : 1);
    if (!binding) {
      assert.deepEqual({ ...installed[0] }, { keystroke: "alt-f8", context: "layout == loopy", action: command });
      assert.match(keys.nextHint(), /Alt\+F8/);
    } else assert.doesNotMatch(keys.nextHint(), /Alt\+F8/);
    panel.actOnReport(panel.snapshot().done[0].key, "acknowledge");
    next("next-attention");
    await new Promise(setImmediate);
    assert.deepEqual(jumps, ["t2"]);
    assert.deepEqual(notices, ["No agents need attention"]);
  }
});

test("History only fetches nearby snippets and keeps search hits and row positions", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...first, key: String(i), id: String(i),
    match: i === 1 ? "search hit" : "" }));
  const f = fixture(req => {
    if (req.op === "list") return { rows };
    if (req.op === "latest") return { latest: { 0: { role: "assistant", text: "last reply" } } };
  });
  const batches = () => f.requests.filter(r => r.op === "latest").map(r => r.rows);
  f.paint(); await f.settle(); f.paint(); f.expire(); await f.settle();
  assert.equal(batches().length, 0);
  f.click("sessions-history"); await f.settle(); f.paint();
  const heights = f.mod.heights.slice();
  f.expire(); await f.settle(); f.paint();
  assert.deepEqual(Array.from(batches()[0], r => r.key), ["0", "2", "3", "4"]);
  assert.ok(batches()[0].every(r => !("title" in r) && !("match" in r) && r.updated === first.updated));
  assert.equal(f.mod.snippets.get("0").text, "last reply");
  assert.deepEqual(f.mod.heights, heights);
  f.scrollTo(0); f.expire(); await f.settle();
  assert.equal(batches().length, 1);
  f.scrollTo(600); f.scrollTo(1000); f.scrollTo(30 + 72 * 48); f.expire(); await f.settle();
  assert.equal(batches().length, 2);
  assert.ok(batches()[1].length && batches()[1].every(r => +r.key >= 70 && +r.key < 78));
  f.mod.scroll.handle.height = 6000;
  f.scrollTo(0); f.expire(); await f.settle();
  assert.equal(batches()[2].length, 24);
  f.mod.close();
});

test("two-line History keeps the summary and shows its project only across projects", async () => {
  const f = fixture(() => ({ rows: [first], latest: { one: { role: "assistant", text: "Last answer" } } }));
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  assert.deepEqual(f.host.sizes.slice(1, -1), [30, 48]);
  assert.ok(f.labels.includes("Last answer"));
  assert.equal(f.labels.filter(s => s === "project").length, 1, "only the scope in the header");
  assert.ok(!f.labels.includes("Codex · project"));
  f.click("sessions-all"); await f.settle(); f.paint();
  assert.deepEqual(f.labels.slice(-3), ["project", " · ", "Last answer"]);
  f.mod.close();
});

test("History uses inline answers immediately, including empty ones, and reads only missing rows", async () => {
  const third = { ...first, key: "three", id: "third" };
  const f = fixture(req => req.op === "list" ? { rows: [first, second, third],
    latest: { one: { role: "assistant", text: "inline" }, two: null } } :
    { latest: { three: { role: "user", text: "late" } } });
  f.paint(); await f.settle();
  assert.equal(f.requests[0].latestLimit, undefined);
  f.click("sessions-history"); await f.settle(); f.paint();
  assert.equal(f.requests.at(-1).latestLimit, 6);
  assert.ok(f.labels.includes("inline"));
  assert.equal(f.mod.snippets.get("two"), null);
  f.expire(); await f.settle(); f.paint();
  assert.deepEqual(Array.from(f.requests.at(-1).rows, r => r.key), ["three"]);
  assert.ok(f.labels.includes("You · late"));
  f.mod.close();
});

test("History combines snippets across partial project scans and refreshes without a second reader", async () => {
  const f = fixture(req => {
    if (req.op !== "list") return;
    if (req.before) return { rows: [second], latest: { two: { role: "user", text: req.before[1] } } };
    const revision = req.since ? "changed" : "initial";
    return { rows: [first], stamp: revision, before: ["100", revision],
      latest: { one: { role: "assistant", text: revision } } };
  });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  assert.ok(f.labels.includes("initial"));
  assert.ok(f.labels.includes("You · initial"));
  f.expire(); await f.settle(); f.tick(); await f.settle(); f.paint();
  assert.ok(f.labels.includes("changed"));
  assert.ok(f.labels.includes("You · changed"));
  f.expire(); await f.settle();
  assert.deepEqual(f.requests.filter(r => r.scope === "project").map(r => r.latestLimit), [6, 5, 6, 5]);
  assert.ok(f.requests.every(req => req.op === "list"));
  f.mod.close();
});

test("History follows the pointer across dates, including a wheel offset applied one frame late", async () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ ...first, id: String(i), key: String(i),
    title: "History " + i, updated: first.updated - (i >= 2 ? 86400000 * 3 : 0) }));
  const f = fixture(req => req.op === "list" ? { rows } : { latest: {} });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.hover(15); assert.equal(f.mod.hoverKey, null);
  f.hover(47); f.elapse(100); f.paint();
  assert.equal(f.mod.hoverKey, "0");
  assert.equal(f.labels.filter(s => s === "History 0").length, 2);
  f.wheel(47, 48); assert.equal(f.mod.hoverKey, "1");
  f.wheel(47, 96); assert.equal(f.mod.hoverKey, null); // next date
  f.wheel(47, 126, true); f.expire(); await f.settle(); f.paint();
  assert.equal(f.mod.hoverKey, "2");
  assert.equal(f.labels.filter(s => s === "History 2").length, 2);
  for (const offset of [400, 700, 900, 990]) f.wheel(47, offset);
  assert.equal(f.mod.hoverKey, "20");
  assert.equal(f.mod.snippetTimer.delay, 90);
  f.expire(); await f.settle(); f.paint();
  assert.equal(f.requests.filter(r => r.op === "latest").length, 2);
  assert.ok(f.requests.every(req => ["list", "latest"].includes(req.op)));
  f.right("20"); f.hover(47); f.paint();
  assert.equal(f.mod.hoverKey, null);
  assert.ok(f.nodes.has("session-preview"));
  assert.equal(f.mod.preview, null);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(f.jumps, []);
  f.mod.close();
});

test("moving across a History heading keeps the card stable, resting there dismisses it", async () => {
  const rows = [first, { ...second, title: "Older", updated: first.updated - 86400000 * 3 }];
  const f = fixture(req => req.op === "list" ? { rows } : { latest: {} });
  f.mod.scroll.handle.height = 300;
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.hover(45); f.elapse(60); f.hover(54); f.elapse(40); f.paint();
  assert.equal(f.labels.filter(s => s === first.title).length, 2);
  f.hover(90); f.elapse(30); f.paint();
  assert.equal(f.labels.filter(s => s === first.title).length, 2);
  f.hover(143); f.elapse(65); f.paint();
  assert.equal(f.labels.filter(s => s === "Older").length, 2);
  f.hover(90); f.elapse(110); f.paint();
  assert.equal(f.labels.filter(s => s === "Older").length, 1);
  assert.equal(f.mod.hoverKey, null);
  f.mod.close();
});

test("History keeps the clicked conversation visible until a different row is clicked", async () => {
  const gate = pending();
  const f = fixture(req => req.op === "preview" && req.id === second.id ? gate.promise :
    req.op === "latest" ? { latest: { two: { role: "assistant", text: "other answer" } } } : undefined);
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.expire(); await f.settle(); f.paint();
  f.pick(first.key); await f.settle(); f.paint();
  const clicked = f.mod.preview;
  f.hover(105); f.expire(); f.paint();
  assert.equal(f.mod.hoverKey, null);
  assert.ok(f.nodes.has("session-resume"));
  assert.equal(f.labels.filter(s => s === "other answer").length, 1);
  assert.ok(!f.requests.some(r => r.op === "preview" && r.id === second.id));
  f.leave(); f.paint();
  assert.equal(f.mod.preview, clicked);
  assert.ok(f.nodes.has("session-resume"));
  f.mod.rebuild(); f.paint();
  f.press(105); f.pick(second.key);
  gate.resolve({ total: 1, messages: [{ role: "assistant", text: "full second" }] });
  await f.settle(); f.paint();
  assert.equal(f.requests.filter(r => r.op === "preview" && r.id === second.id).length, 1);
  assert.equal(f.mod.preview.page.messages[0].text, "full second");
  assert.deepEqual(f.launches, []);
  assert.deepEqual(f.jumps, []);
  f.mod.close();
});

test("History still loads visible summaries while a context-menu preview is locked", async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ ...first, id: String(i), key: String(i) }));
  const f = fixture(req => req.op === "list" ? { rows } : req.op === "latest" ? { latest: {} } : undefined);
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.expire(); await f.settle(); f.paint();
  f.right("0"); f.click("session-preview"); await f.settle(); f.paint();
  const clicked = f.mod.preview;
  f.wheel(45, 480, true); f.expire(); await f.settle(); f.paint();
  assert.ok(f.requests.some(r => r.op === "latest" && r.rows.some(row => row.id === "10")));
  assert.deepEqual(f.requests.filter(r => r.op === "preview").map(r => r.id), ["0"]);
  assert.equal(f.mod.hoverKey, null);
  assert.equal(f.mod.preview, clicked);
  f.right("10"); f.key("escape");
  assert.equal(f.mod.menu, null);
  assert.equal(f.mod.preview, clicked);
  f.key("escape"); f.hover(45);
  assert.equal(f.mod.hoverKey, "10");
  f.mod.close();
});

test("History search glances use the matching text and never prefetch the full search result", async () => {
  const f = fixture(req => req.op === "list" ? { rows: [{ ...first, match: "matching line" }] } : undefined);
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.input.set_value("matching"); f.expire(); await f.settle(); f.paint();
  f.hover(45); f.expire(); await f.settle(); f.paint();
  assert.ok(f.labels.includes("matching") && f.labels.includes(" line"), "highlight only the hit in the row");
  assert.equal(f.labels.filter(s => s === "matching line").length, 1, "plain text in the glance");
  assert.ok(f.requests.every(req => req.op === "list"));
  f.click("sessions-recent"); f.expire(); await f.settle(); f.paint();
  assert.equal(f.mod.hoverKey, null);
  f.mod.close();
});

test("search highlights literal Unicode hits in aliases, underlying titles, paths and IDs", async () => {
  const row = { ...first, title: "整理🙂对话", id: "qa-test-123", cwd: "C:\\Development\\Demo" };
  const f = fixture(() => ({ rows: [row] }));
  f.host.aliases = { "codex/qa-test-123": "Fix [A.*] now" };
  f.paint(); await f.settle(); f.paint();
  for (const [query, visible] of [["[a.*]", "[A.*]"], ["🙂对", "🙂对"], ["\\dev", "\\Dev"], ["test-1", "test-1"]]) {
    f.input.set_value(query); f.expire(); await f.settle(); f.paint();
    assert.ok(f.labels.includes(visible), visible);
    assert.deepEqual(f.host.sizes.slice(1, -1), [48]);
  }
  f.input.set_value(""); await f.settle(); f.paint();
  assert.ok(f.labels.includes("Fix [A.*] now"));
  assert.equal(row.title, "整理🙂对话");
  assert.ok(f.requests.every(req => req.op === "list"));
  f.mod.close();
});

test("late snippets are discarded after leaving History or switching projects", async () => {
  for (const project of [false, true]) {
    const gate = pending();
    const f = fixture(req => req.op === "latest" ? gate.promise : undefined);
    f.paint(); f.click("sessions-history"); await f.settle(); f.paint(); f.expire();
    assert.equal(f.requests.at(-1).op, "latest");
    if (project) { f.move({ key: "other", cwd: "/other" }); f.paint(); }
    else f.click("sessions-recent");
    gate.resolve({ latest: { one: { role: "user", text: "previous project" } } });
    await f.settle(); f.paint();
    assert.equal(f.mod.snippets.size, 0);
    assert.ok(!f.mod.reading);
    f.mod.close();
  }
});

test("History restores rows and snippets immediately and quietly verifies the saved revision", async () => {
  const gate = pending();
  const f = fixture(req => req.op === "latest" ? { latest: { one: { role: "assistant", text: "saved" } } } :
    req.op !== "list" ? undefined : req.since ? gate.promise : { ...result, stamp: req.scope });
  f.paint(); await f.settle(); f.click("sessions-history"); await f.settle();
  f.paint(); f.expire(); await f.settle();
  f.pick("one"); await f.settle(); f.paint();
  f.click("sessions-recent");
  const count = f.requests.length;
  f.click("sessions-history");
  assert.equal(f.requests.length, count);
  assert.equal(f.mod.loading, false);
  assert.equal(f.mod.preview, null);
  assert.equal(f.mod.pages.size, 0);
  assert.equal(f.mod.root, first.cwd);
  assert.equal(f.mod.items.length, 2);
  assert.ok(f.labels.includes("saved"));
  f.expire();
  assert.equal(f.requests.length, count);
  assert.equal(f.tick(), 650);
  assert.equal(f.requests.at(-1).since, "project");
  assert.equal(f.mod.items.length, 2);
  gate.resolve({ rows: [second], stamp: "new" });
  await f.settle(); f.paint();
  assert.equal(f.mod.items.length, 1);
  assert.equal(f.mod.items[0].key, second.key);
  assert.equal(f.mod.snippets.has("one"), false);
  f.mod.close();
  assert.equal(f.mod.historyPages.size, 0);
});

test("History cache isolates projects, scopes, agent filters and queries and respects refresh and expiry", async () => {
  const f = fixture(req => req.op === "list" ? { ...result, stamp: "ok" } : undefined);
  const cold = async () => {
    assert.equal(f.mod.items.length, 0);
    assert.equal(f.mod.loading, true);
    f.expire(); await f.settle(); f.paint();
  };
  f.paint(); await f.settle(); f.click("sessions-history"); await cold();
  f.click("sessions-all"); await cold();
  f.click("sessions-project"); assert.equal(f.mod.items.length, 2);
  f.click("sessions-filter"); f.click("filter-pi"); await cold();
  f.input.set_value("query"); await cold();
  f.click("sessions-clear"); assert.equal(f.mod.items.length, 2);
  f.click("refresh-sessions"); await cold();
  for (let i = 0; i < 5; i++) {
    f.move({ key: "project-" + i, wsl: "Ubuntu", cwd: "/other-" + i }); f.paint(); await cold();
  }
  assert.equal(f.mod.historyPages.size, 3);
  f.move({ key: "native", windows: true, cwd: "/other-4" }); f.paint(); await cold();
  f.click("sessions-recent"); await f.settle(); f.paint();
  for (const entry of f.mod.historyPages.values()) entry.at -= 31000;
  f.click("sessions-history"); await cold();
  f.mod.close();
});

test("History paints a small first screen before the rest and resumes after a quick tab change", async () => {
  const rows = Array.from({ length: 105 }, (_, i) => ({ ...first, id: "history" + i, key: "k" + i }));
  const head = ["500", "k5"], cursor = ["100", "k99"];
  const delayed = pending();
  let fills = 0;
  const f = fixture(req => {
    if (req.op !== "list" || req.scope !== "project") return;
    if (req.since) return { unchanged: true, stamp: "a" };
    if (!req.before) return { rows: rows.slice(0, req.headLimit), before: head, stamp: "a",
      latest: { k0: { role: "assistant", text: "first screen" } } };
    if (req.before[1] === "k5") return ++fills === 1 ? delayed.promise :
      { rows: rows.slice(6, 6 + req.limit), before: cursor };
    return { rows: rows.slice(100) };
  });
  f.paint(); await f.settle(); f.paint();
  f.click("sessions-history"); await new Promise(setImmediate); f.paint();
  assert.equal(f.mod.loading, true);
  assert.equal(f.mod.items.length, 6);
  assert.ok(f.labels.includes("first screen"));
  assert.equal(f.requests.at(-1).limit, 94);
  assert.equal(f.requests.at(-1).latestLimit, undefined);
  assert.ok(!f.nodes.has("session-more"));
  f.click("sessions-recent"); f.click("sessions-history");
  assert.equal(f.mod.items.length, 6);
  assert.ok(f.labels.includes("first screen"));
  assert.deepEqual(f.requests.at(-1).before, head);
  delayed.resolve({ rows: [second] });
  await f.settle(); f.paint();
  assert.equal(f.mod.items.length, 100);
  assert.equal(f.mod.extended, false);
  assert.deepEqual(Array.from(f.mod.items, r => r.key), rows.slice(0, 100).map(r => r.key));
  assert.equal(f.tick(), 650); await f.settle();
  assert.equal(f.requests.at(-1).since, "a");
  assert.equal(f.requests.at(-1).headLimit, undefined);
  f.click("session-more"); await f.settle();
  assert.deepEqual(f.requests.at(-1).before, cursor);
  assert.deepEqual(Array.from(f.mod.items, r => r.key), rows.map(r => r.key));
  f.mod.close();
});

test("a sparse History first screen survives a failed continuation and retries from its cursor", async () => {
  let fail = true;
  const f = fixture(req => {
    if (req.op !== "list" || req.scope !== "project") return;
    if (!req.before) return { rows: [], before: ["500", "skip"], stamp: "a" };
    if (req.before[1] === "skip") return { rows: [first], before: ["200", "one"] };
    if (fail) throw Error("temporarily unavailable");
    return { rows: [second] };
  });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  assert.deepEqual(f.requests.filter(r => r.scope === "project").map(r => r.headLimit), [6, 6, undefined]);
  assert.equal(f.mod.items[0].key, first.key);
  assert.ok(f.nodes.has("session-more"));
  fail = false;
  f.click("session-more"); await f.settle(); f.paint();
  assert.equal(f.requests.at(-1).limit, 99);
  assert.equal(f.mod.items.length, 2);
  assert.ok(!f.nodes.has("session-more"));
  assert.equal(f.mod.error, null);
  f.mod.close();
});

test("History restores the original first-page cursor after browsing older pages", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...first, key: "k" + i, id: "id" + i }));
  const cursor = ["42", "k99"];
  const f = fixture(req => req.op !== "list" ? undefined : req.before ?
    { rows: [second], before: undefined } : { rows, before: cursor, stamp: "same" });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.click("session-more"); await f.settle(); f.paint();
  assert.equal(f.mod.items.length, 101);
  f.click("sessions-recent"); f.click("sessions-history");
  assert.equal(f.mod.items.length, 100);
  assert.deepEqual(f.mod.more, cursor);
  f.click("session-more"); await f.settle();
  assert.equal(f.mod.items.at(-1).key, second.key);
  assert.deepEqual(f.requests.at(-1).before, cursor);
  f.mod.close();
});

test("a failed snippet read never blocks preview or repeats on every frame", async () => {
  const f = fixture(req => { if (req.op === "latest") throw Error("not available"); });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  for (let i = 0; i < 3; i++) { f.scrollTo(0); f.expire(); await f.settle(); f.paint(); }
  assert.equal(f.requests.filter(r => r.op === "latest").length, 1);
  assert.equal(f.mod.error, null);
  f.pick(first.key); f.expire(); await f.settle();
  assert.equal(f.mod.preview.page.total, 1);
  f.mod.close();
});

test("pinning from History keeps 12 Recent rows, excludes duplicates and survives reopening per environment", async () => {
  const storage = new Map();
  const recent = Array.from({ length: 12 }, (_, i) => ({ ...first, key: "k" + i, id: "id" + i }));
  const read = req => {
    const rows = req.limit && !req.pinned ? recent : [...recent, second];
    return { rows: rows.filter(r => !req.agent || r.agent === req.agent) };
  };
  const f = fixture(read, storage);
  f.paint(); await f.settle(); f.paint();
  f.click("sessions-history"); await f.settle(); f.paint();
  f.right("two"); f.click("session-pin");
  assert.equal(f.mod.rows[0].group, "Today");
  assert.equal(f.mod.rows.at(-1).key, "two");
  f.click("sessions-recent"); await f.settle(); f.paint();
  assert.deepEqual(Array.from(f.requests.at(-1).pinned), ["two"]);
  const keys = ["pinned", "two", "recent", ...recent.map(r => r.key)];
  assert.deepEqual(Array.from(f.mod.rows, r => r.key), keys);
  f.hover(48); assert.equal(f.mod.hoverKey, "two");
  f.hover(85); assert.equal(f.mod.hoverKey, null);
  assert.ok(!JSON.stringify([...storage]).includes(second.title));
  assert.ok(!JSON.stringify([...storage]).includes(second.cwd));
  f.mod.close();
  const g = fixture(read, storage);
  g.paint(); await g.settle(); g.paint();
  assert.deepEqual(Array.from(g.mod.rows, r => r.key), keys);
  g.click("sessions-filter"); g.click("filter-codex"); await g.settle(); g.paint();
  assert.deepEqual(Array.from(g.mod.rows, r => r.key), recent.map(r => r.key));
  g.click("sessions-filter"); g.click("filter-null"); await g.settle(); g.paint();
  g.right("two"); assert.ok(g.labels.includes("Unpin"));
  for (const where of [{ key: "windows", windows: true }, { key: "wsl2", wsl: "Other" }]) {
    g.move(where); g.paint(); await g.settle();
    assert.equal(g.mod.pinned.size, 0);
  }
  g.mod.close();
});

test("pins stay in pin order, unpin returns to normal order and Done is mutually exclusive", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  const act = (key, id = "session-pin") => { f.right(key); f.click(id); };
  act("one"); act("two");
  assert.deepEqual(Array.from(f.mod.rows, r => r.key), ["pinned", "two", "one"]);
  act("one", "session-toggle");
  assert.deepEqual(Array.from(f.mod.rows, r => r.key), ["pinned", "two", "done"]);
  f.pick("done"); f.paint(); act("one");
  assert.equal(f.mod.done.size, 0);
  assert.deepEqual(Array.from(f.mod.rows, r => r.key), ["pinned", "one", "two"]);
  act("one"); act("two");
  assert.deepEqual(Array.from(f.mod.rows, r => r.key), ["one", "two"]);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(f.jumps, []);
  f.mod.close();
});

test("Done survives reopening, is environment-scoped and preserves the actual history", async () => {
  const storage = new Map();
  const f = fixture(undefined, storage);
  f.paint(); await f.settle(); f.paint();
  f.right(first.key); f.click("session-toggle");
  assert.deepEqual(Array.from(f.mod.rows, row => row.key), ["two", "done"]);
  assert.equal(f.mod.rows.at(-1).count, 1);
  assert.equal(f.requests.length, 1);
  assert.ok(!JSON.stringify([...storage]).includes(first.title));
  assert.ok(!JSON.stringify([...storage]).includes(first.cwd));
  f.click("sessions-history"); await f.settle();
  assert.ok(f.mod.rows.some(row => row.key === first.key));
  f.mod.close();
  const g = fixture(undefined, storage);
  g.paint(); await g.settle(); g.paint();
  assert.equal(g.mod.rows[0].key, "two");
  g.move({ key: "windows", windows: true, cwd: "C:/Test" });
  g.paint(); await g.settle();
  assert.equal(g.mod.rows[0].key, first.key);
  g.move({ key: "wsl", wsl: "Ubuntu", cwd: first.cwd });
  g.paint(); await g.settle(); g.paint();
  g.pick("done"); g.paint();
  assert.equal(g.mod.rows.at(-1).key, first.key);
  g.right(first.key); g.click("session-toggle");
  assert.equal(g.mod.rows[0].key, first.key);
  assert.equal(g.mod.done.size, 0);
  assert.deepEqual(g.launches, []);
  g.mod.close();
});

test("right-click preview works on running sessions, and moving to Done never stops a terminal", async () => {
  const f = fixture(req => req.op === "running" ? { running } : undefined);
  f.terminals.push(liveTerminal);
  f.paint(); await f.settle(); f.paint();
  f.right(first.key); f.click("session-preview"); f.expire(); await f.settle(); f.paint();
  f.click("session-mark");
  assert.equal(f.mod.preview, null);
  assert.equal(f.mod.rows.at(-1).count, 1);
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(f.launches, []);
  assert.equal(f.mod.live.size, 1);
  f.mod.close();
});

test("a failed local write does not hide the row", async () => {
  const f = fixture(undefined, { get() {}, set() { throw Error("unavailable"); } });
  f.paint(); await f.settle(); f.paint();
  f.right(first.key); f.click("session-toggle");
  assert.equal(f.mod.done.size, 0);
  assert.equal(f.mod.rows[0].key, first.key);
  assert.match(f.mod.error, /save/);
  f.right(first.key); f.click("session-pin");
  assert.equal(f.mod.pinned.size, 0);
  assert.equal(f.mod.rows[0].key, first.key);
  f.mod.close();
});

test("expanding Done finds older pages and a restored conversation remains in Recent after reopening", async () => {
  const storage = new Map();
  const page = Array.from({ length: 100 }, (_, i) => ({ ...first, key: String(i), id: "session_" + i, updated: Date.now() - 5000 }));
  const read = req => req.before ? { rows: [second] } : { rows: page, before: ["1", "cursor"] };
  const f = fixture(undefined, storage);
  f.paint(); await f.settle(); f.paint();
  f.right(second.key); f.click("session-toggle"); f.mod.close();
  const g = fixture(read, storage);
  g.paint(); await g.settle(); g.paint();
  assert.equal(g.mod.rows.at(-1).key, "done");
  assert.equal(g.requests.length, 1);
  g.pick("done"); await g.settle(); g.paint();
  assert.equal(g.mod.rows.at(-1).key, second.key);
  g.right(second.key); g.click("session-toggle"); g.mod.close();
  const h = fixture(read, storage);
  h.paint(); await h.settle();
  assert.equal(h.mod.rows[0].key, second.key);
  h.mod.close();
});

test("date buckets use local calendar boundaries across a year change", () => {
  const { grouped } = functionsFrom(main, { View: class {} }, ["grouped"]);
  const dates = [1, 0, -2, -8].map(day => ({ updated: new Date(2026, 0, day, 23, 59).valueOf() }));
  const rows = grouped(dates, new Date(2026, 0, 1, 23, 59));
  assert.deepEqual(Array.from(rows.filter(r => r.group), r => r.group), ["Today", "Yesterday", "Previous 7 days", "Dec 2025"]);
  assert.equal(rows[1].when, "23:59");
});

test("Recent is short, spans projects and searches past its visible limit, History preserves its scope", async () => {
  const rows = Array.from({length: 16}, (_, i) => ({ ...first, key: String(i), cwd: "/project" + i }));
  const f = fixture(() => ({ rows }));
  f.paint(); await f.settle(); f.paint();
  assert.equal(f.mod.mode, "recent");
  assert.equal(f.mod.rows.length, 12);
  assert.equal(f.requests[0].scope, "all");
  assert.ok(!f.nodes.has("sessions-project"));
  f.input.set_value("project"); f.expire(); await f.settle();
  assert.equal(f.mod.rows.length, 16);
  f.click("sessions-history"); await f.settle(); f.paint();
  assert.equal(f.mod.rows[0].group, "Today");
  assert.equal(f.requests.at(-1).scope, "project");
  f.click("sessions-all"); f.click("sessions-recent"); f.click("sessions-history");
  await f.settle();
  assert.equal(f.requests.at(-1).scope, "all");
  assert.equal(f.requests.at(-1).query, "project");
  f.mod.close();
});

test("compact timestamps stay short and tolerate clock skew", () => {
  const { elapsed } = functionsFrom(main, { View: class {} }, ["elapsed"]);
  const now = Date.now();
  assert.deepEqual([-1, 5, 83, 1441].map(n => elapsed(now - 60000 * n, now)), ["now", "5m", "1h", "1d"]);
});

test("the small Recent page is reused across projects, bypassed by refresh and refilled after Done", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...first, id: "i" + i, key: "k" + i }));
  const f = fixture(req => req.before ? { rows: [second] } : { rows, before: ["2", "cursor"] });
  f.paint(); await f.settle(); f.paint();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].limit, 12);
  f.move({ key: "two", wsl: "Ubuntu", cwd: "/elsewhere" }); f.paint();
  assert.equal(f.mod.rows.length, 12);
  assert.equal(f.requests.length, 1);
  f.click("refresh-sessions"); await f.settle(); f.paint();
  assert.equal(f.requests.length, 2);
  f.right("k0"); f.click("session-toggle"); await f.settle();
  assert.equal(f.mod.rows[11].key, second.key);
  assert.equal(f.mod.rows[12].key, "done");
  f.move({ key: "native", windows: true, cwd: "C:/Work" }); f.paint();
  assert.equal(f.mod.rows.length, 0);
  await f.settle(); f.mod.close();
});

const liveTerminal = { address: "t1", pid: 77, agent: "codex", status: "working", foreground: { pid: 99 } };
const running = { t1: { agent: first.agent, id: first.id } };

test("Recent scopes its cache and unlinked terminals to a project without changing History", async () => {
  const f = fixture(req => req.op === "list" && req.scope === "project"
    ? { root: req.cwd, rows: [{ ...first, cwd: req.cwd }] } : undefined);
  f.terminals.push({ ...liveTerminal, created: 300, cwd: "/project/sub" },
    { ...liveTerminal, created: 301, address: "t2", cwd: "/project-other" });
  const addresses = () => Array.from(f.mod.rows.filter(r => r.terminal), r => r.terminal.address);
  f.paint(); await f.settle(); f.paint();
  assert.deepEqual(addresses(), ["t1", "t2"]);
  f.click("sessions-scope"); await f.settle(); f.paint();
  assert.deepEqual(addresses(), ["t1"]);
  assert.equal(f.mod.items.length, 1);
  f.move({ key: "sibling", wsl: "Ubuntu", cwd: "/project-other" }); f.paint();
  assert.equal(f.mod.items.length, 0);
  await f.settle(); f.paint();
  assert.equal(f.mod.items[0].cwd, "/project-other");
  assert.deepEqual(addresses(), ["t2"]);
  f.click("sessions-history"); await f.settle(); f.paint();
  f.click("sessions-all"); await f.settle(); f.paint();
  f.click("sessions-recent"); await f.settle(); f.paint();
  assert.deepEqual(addresses(), ["t2"]);
  f.click("sessions-scope"); await f.settle();
  assert.deepEqual(addresses(), ["t1", "t2"]);
  f.mod.close();
});

test("folding a group preserves its count and the virtual list's hit targets", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  f.right("one"); f.click("session-pin");
  const keys = () => Array.from(f.mod.rows, r => r.key);
  f.pick("pinned"); f.paint();
  assert.deepEqual(keys(), ["pinned", "recent", "two"]);
  assert.equal(f.mod.rows[0].count, 1);
  assert.deepEqual(f.labels.slice(f.labels.indexOf("Pinned"), f.labels.indexOf("Recent", f.labels.indexOf("Pinned")) + 2),
    ["Pinned", "1", "Recent", "1"]);
  f.hover(70); assert.equal(f.mod.hoverKey, "two");
  f.pick("pinned"); f.paint();
  assert.deepEqual(keys(), ["pinned", "one", "recent", "two"]);
  assert.equal(f.requests.length, 1);
  f.click("sessions-history"); await f.settle(); f.paint();
  f.pick("group-Today"); f.paint();
  assert.deepEqual(keys(), ["group-Today"]);
  assert.equal(f.mod.rows[0].count, 2);
  assert.deepEqual(f.labels.slice(-2), ["Today", "2"]);
  f.pick("group-Today"); f.paint();
  assert.deepEqual(keys(), ["group-Today", "one", "two"]);
  f.mod.close();
});

test("Running without history offers only Delegate and binds it to the clicked terminal", async () => {
  for (const where of [{ key: "wsl", wsl: "Ubuntu", cwd: "/work/app" },
    { key: "windows", windows: true, cwd: "C:\\work\\app" }]) {
    const f = fixture(() => { throw Error("Reader unavailable"); });
    f.move(where);
    const agent = { ...liveTerminal, created: 300, name: "Reviewer", cwd: where.cwd };
    f.terminals.push(agent, { ...agent, address: "remote/t2" },
      { ...agent, address: "t3", foreground: { name: "pwsh.exe" } });
    f.paint();
    assert.deepEqual(Array.from(f.mod.rows, r => r.group || r.terminal.address), ["Running", "t1"]);
    const key = f.mod.rows[1].key;
    assert.ok(["Reviewer", "t1", "app"].every(s => f.labels.includes(s)));
    await f.settle(); f.paint();
    f.hover(40); f.expire(); f.paint();
    assert.ok(f.labels.includes(where.cwd));
    f.press(40); f.right(key);
    assert.ok(["session-preview", "session-pin", "session-toggle", "session-message", "session-attach"].every(id => !f.nodes.has(id)));
    f.click("session-delegate");
    const [spec] = f.overlays;
    assert.ok(spec.modal && spec.mod === "loopy-sessions");
    assert.deepEqual({ ...spec.props.agentMessage.initiator }, {
      agent: "codex", address: "t1", pid: 77, created: 300, foreground: 99, name: "Reviewer",
    });
    assert.equal(spec.props.agentMessage.target, undefined);
    assert.deepEqual(f.jumps, []);
    f.host.panes = [{ terminal: "t1", pane: "p5" }];
    f.pick(key);
    f.host.panes = [];
    f.pick(key);
    f.terminals[0] = { ...agent, foreground: { pid: 200 } };
    f.pick(key);
    assert.match(f.mod.error, /terminal changed/);
    assert.deepEqual(f.jumps, [["pane.focus", { pane: "p5" }], ["terminal.peek", { terminal: "t1" }]]);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.requests.map(r => r.op), ["list", "running"]);
    f.mod.close();
  }
});

test("Running offers Add to Agent for both Pi and the verified agy session after an update", async () => {
  const agy = { ...first, agent: "agy", key: "agy-key", id: "agy-session" };
  const pi = { ...second, agent: "pi" };
  const f = fixture(req => {
    if (req.op === "list") return { rows: [agy, pi] };
    if (req.op === "running") return { running: {
      t7w: { agent: "pi", id: pi.id }, t7x: { agent: "agy", id: agy.id },
    } };
  });
  for (const [address, agent, pid] of [["t7w", "pi", 10], ["t7x", "agy", 20]])
    f.terminals.push({ address, agent, pid, created: pid, status: "done", foreground: { pid: pid + 1, name: agent } });
  f.paint(); await f.settle(); f.paint();
  assert.deepEqual(Array.from(f.mod.rows, r => r.key), ["running", pi.key, agy.key]);
  for (const row of [pi, agy]) {
    f.right(row.key);
    assert.ok(["session-attach", "session-latest", "session-delegate"].every(id => f.nodes.has(id)));
    f.click("session-attach");
    assert.equal(f.mod.preview.row.id, row.id);
    assert.ok(f.nodes.has("session-add-reference") && f.nodes.has("session-mode-messages"));
    f.click("session-close");
  }
  f.mod.close();
});

test("Running stays between Pinned and Recent when folded or expanded", async () => {
  const third = { ...second, key: "three", id: "third" };
  const f = fixture(req => req.op === "running" ? { running } :
    req.op === "list" ? { ...result, rows: [first, second, third] } : undefined);
  const keys = () => Array.from(f.mod.rows, r => r.key);
  f.terminals.push({ ...liveTerminal, created: 300 });
  f.paint(); await f.settle(); f.paint();
  f.right("two"); f.click("session-pin");
  assert.deepEqual(keys(), ["pinned", "two", "running", "one", "recent", "three"]);
  f.pick("running"); f.paint();
  assert.deepEqual(keys(), ["pinned", "two", "running", "recent", "three"]);
  f.pick("running"); f.paint();
  assert.deepEqual(keys(), ["pinned", "two", "running", "one", "recent", "three"]);
  f.mod.close();
});

test("Running deduplicates matched conversations and keeps preview, pin and archive state", async () => {
  const f = fixture(req => req.op === "running" ? { running } : undefined);
  const keys = () => Array.from(f.mod.rows, r => r.key);
  f.terminals.push({ ...liveTerminal, created: 300 });
  f.paint(); await f.settle(); f.paint();
  assert.deepEqual(keys(), ["running", "one", "recent", "two"]);
  f.right("one"); f.click("session-preview"); await f.settle(); f.paint();
  assert.equal(f.mod.preview.row.id, first.id);
  f.right("one"); f.click("session-pin");
  assert.deepEqual(keys(), ["running", "one", "recent", "two"]);
  const agent = f.terminals.pop(); f.paint();
  assert.deepEqual(keys(), ["pinned", "one", "recent", "two"]);
  f.terminals.push(agent); f.paint(); await f.settle(); f.paint();
  f.right("one"); f.click("session-toggle");
  assert.deepEqual(keys(), ["running", "one", "recent", "two"]);
  f.terminals.pop(); f.paint();
  assert.deepEqual(keys(), ["two", "done"]);
  f.pick("done");
  assert.deepEqual(keys(), ["two", "done", "one"]);
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("Running follows the agent filter and stays out of search, history and snippet requests", async () => {
  const f = fixture(req => req.op === "list" ?
    { rows: result.rows.filter(r => !req.agent || req.agent === r.agent) } : undefined);
  f.terminals.push({ ...liveTerminal, created: 300 }, { ...liveTerminal, address: "t2", agent: "pi", created: 301 });
  const addresses = () => Array.from(f.mod.rows.filter(r => r.terminal), r => r.terminal.address);
  f.paint(); await f.settle(); f.paint();
  assert.deepEqual(addresses(), ["t1", "t2"]);
  f.click("sessions-filter"); f.click("filter-pi");
  assert.deepEqual(addresses(), ["t2"]);
  await f.settle(); f.paint();
  f.hover(45); f.expire(); await f.settle();
  assert.equal(f.requests.some(r => r.op === "latest"), false);
  f.hover(120); f.expire(); await f.settle();
  assert.equal(f.mod.hoverKey, second.key);
  assert.deepEqual(Array.from(f.requests.find(r => r.op === "latest").rows, r => r.id), ["second"]);
  f.input.set_value("hello"); f.expire(); await f.settle(); f.paint();
  assert.deepEqual(addresses(), []);
  f.input.set_value(""); f.paint();
  assert.deepEqual(addresses(), ["t2"]);
  f.click("sessions-history"); await f.settle(); f.paint();
  assert.deepEqual(addresses(), []);
  f.mod.close();
});

test("only linked sessions offer Delegate while Preview, Pin and Move to Done stay available", async () => {
  const f = fixture(req => req.op === "running" ? { running } : undefined);
  f.terminals.push({ ...liveTerminal, created: 300, name: "Reviewer" });
  f.paint(); await f.settle(); f.paint();
  for (const tab of ["sessions-recent", "sessions-history"]) {
    f.click(tab); await f.settle(); f.paint();
    f.right(second.key);
    assert.ok(!f.nodes.has("session-message"));
    assert.ok(!f.nodes.has("session-delegate"));
    f.right(first.key);
    assert.ok(!f.nodes.has("session-message"));
    assert.ok(["session-preview", "session-delegate", "session-pin", "session-toggle"].every(id => f.nodes.has(id)));
  }
  f.click("session-delegate");
  const [spec] = f.overlays;
  assert.equal(spec.kind, "dialog");
  assert.ok(spec.modal);
  assert.equal(spec.mod, "loopy-sessions");
  const target = spec.props.agentMessage.initiator;
  assert.equal(target.name, "Reviewer");
  assert.equal(target.id, first.id);
  assert.equal(target.address, "t1");
  assert.equal(target.foreground, 99);
  assert.equal(target.created, 300);
  assert.equal(f.mod.menu, null);
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("automatic refresh coalesces terminal changes and keeps open previews and pins", async () => {
  const added = { ...second, key: "three", id: "three", updated: second.updated + 1 };
  let rows = [first, second];
  const f = fixture(req => req.op === "list" ? { rows, stamp: "page" } :
    req.op === "running" ? { running } : undefined);
  f.terminals.push(liveTerminal);
  f.paint(); await f.settle(); f.paint();
  f.right("one"); f.click("session-pin"); f.pick("two"); await f.settle(); f.paint();
  const open = f.mod.preview;
  rows = [added, first, second];
  for (const status of ["blocked", "working", "done"]) {
    f.terminals[0].status = status;
    f.paint();
  }
  assert.equal(f.tick(), 650);
  await f.settle(); f.paint(); await f.settle();
  assert.equal(f.requests.filter(r => r.op === "list").length, 2);
  assert.deepEqual(Array.from(f.requests.filter(r => r.op === "list").at(-1).pinned), ["one"]);
  assert.deepEqual(Array.from(f.mod.rows, r => r.key), ["pinned", "one", "recent", "three", "two"]);
  assert.equal(f.mod.preview, open);
  assert.equal(f.mod.live.get("one").address, "t1");
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(f.launches, []);
  f.mod.close();
  assert.equal(f.refresh.size, 0);
});

test("idle refresh uses the last stamp, backs off, stops when hidden and retries after failure", async () => {
  let fail = false;
  const f = fixture(req => {
    if (fail) throw Error("temporary");
    return req.since ? { unchanged: true, stamp: req.since } : { ...result, stamp: "first" };
  });
  f.paint(); await f.settle(); f.paint();
  const previous = f.mod.rows;
  assert.equal(f.tick(), 6000); await f.settle();
  assert.equal(f.requests.at(-1).since, "first");
  assert.equal(f.tick(), 12000); await f.settle();
  f.host.visible = false;
  f.tick(); f.paint();
  assert.equal(f.refresh.size, 0);
  assert.equal(f.requests.length, 3);
  f.host.visible = true;
  f.paint(); fail = true;
  assert.equal(f.tick(), 650); await f.settle();
  assert.equal(f.mod.rows, previous);
  assert.equal(f.mod.error, null);
  const active = { key: "wsl", wsl: "Ubuntu", cwd: first.cwd };
  f.move(null); f.tick();
  assert.equal(f.requests.length, 4);
  assert.equal(f.refresh.size, 0);
  f.move(active); f.paint();
  assert.equal(f.refresh.size, 1);
  f.input.set_value("a query"); f.paint(); f.expire(); await f.settle(); f.paint();
  assert.equal(f.refresh.size, 0);
  f.mod.close();
});

test("a busy list holds its order until the pointer leaves, with no repeated reads", async () => {
  const f = fixture(req => req.op === "list" ? (req.since ? { rows: [second, first], stamp: "b" }
    : { ...result, stamp: "a" }) : undefined);
  f.paint(); await f.settle(); f.paint();
  f.hover(21);
  f.tick(); await f.settle(); f.paint();
  assert.equal(f.mod.hoverKey, "one");
  assert.equal(f.mod.rows[0].key, "one");
  f.tick(); await f.settle();
  assert.equal(f.requests.length, 2);
  f.leave();
  f.tick(); await f.settle();
  assert.equal(f.mod.rows[0].key, "two");
  assert.equal(f.requests.length, 2);
  f.mod.close();
});

test("a reply refresh invalidates only its own page and ignores an older snippet still in flight", async () => {
  const batch = pending();
  let late = true;
  const f = fixture(req => {
    if (req.op === "list") return req.since ?
      { rows: [{ ...first, updated: first.updated + 1 }, second], stamp: "new" } : { ...result, stamp: "old" };
    if (req.op === "latest") return late ? batch.promise : { latest: { one: { role: "assistant", text: "new" } } };
  });
  f.paint(); await f.settle(); f.paint();
  await f.mod.page(first); await f.mod.page(second);
  const saved = f.mod.pages.get("two");
  f.hover(20); f.expire(); f.tick();
  await new Promise(setImmediate);
  batch.resolve({ latest: { one: { role: "assistant", text: "old" }, two: { role: "user", text: "kept" } } });
  await f.settle(); f.paint();
  assert.equal(f.mod.pages.has("one"), false);
  assert.equal(f.mod.pages.get("two"), saved);
  assert.equal(f.mod.snippets.has("one"), false);
  assert.equal(f.mod.snippets.get("two").text, "kept");
  late = false;
  f.expire(); await f.settle(); f.paint();
  assert.deepEqual(Array.from(f.requests.at(-1).rows, r => r.key), ["one"]);
  assert.ok(f.labels.includes("new"));
  f.mod.close();
});

test("History refresh keeps the scroll anchor, older pages and cursor when a session moves to the front", async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ ...first, id: "id" + i, key: "k" + i, updated: first.updated - i }));
  const cursor = i => [String(rows[i].updated) + "000000", rows[i].key];
  const f = fixture(req => {
    if (req.op !== "list") return { latest: {} };
    if (req.before) return { rows: rows.slice(100), before: cursor(199) };
    if (req.since) return { rows: [{ ...rows[150], updated: first.updated + 1 }, ...rows.slice(0, 99)],
      before: cursor(98), stamp: "moved" };
    return { rows: rows.slice(0, 100), before: cursor(99), stamp: "initial" };
  });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.click("session-more"); await f.settle(); f.paint();
  let anchor;
  f.mod.scroll.scroll_to_item = i => { anchor = f.mod.rows[i].key; };
  f.scrollTo(30 + 48 * 4);
  f.tick(); await f.settle(); f.paint();
  assert.equal(anchor, "k4");
  assert.equal(f.mod.items[0].key, "k150");
  assert.equal(f.mod.items.length, 200);
  assert.equal(new Set(f.mod.items.map(r => r.key)).size, 200);
  assert.deepEqual(f.mod.more, cursor(199));
  f.mod.close();
});

test("History keeps the last good rows and snippets during a partial project scan", async () => {
  const next = pending();
  const f = fixture(req => {
    if (req.op === "latest") return { latest: { one: { role: "assistant", text: "before" } } };
    if (req.before) return next.promise;
    if (req.since) return { rows: [], before: ["100", "cursor"], stamp: "b" };
    return { ...result, stamp: "a" };
  });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.expire(); await f.settle(); f.tick(); await new Promise(setImmediate);
  assert.equal(f.requests.at(-1).before[1], "cursor");
  assert.equal(f.mod.items.length, 2);
  next.resolve({ rows: [{ ...first, updated: first.updated + 10 }] });
  await f.settle(); f.paint();
  assert.ok(f.labels.includes("before"));
  assert.equal(f.mod.snippets.get("one").stale, true);
  f.expire(); await f.settle();
  assert.equal(f.mod.snippets.get("one").stale, undefined);
  assert.equal(f.mod.items.length, 1);
  f.mod.close();
});

test("an automatic retry clears the initial list error and waits for a menu to close", async () => {
  let failed = false;
  const f = fixture(() => {
    if (!failed) { failed = true; throw Error("unavailable"); }
    return result;
  });
  f.paint(); await f.settle(); f.paint();
  assert.equal(f.mod.error, "unavailable");
  f.tick(); await f.settle(); f.paint();
  assert.equal(f.mod.error, null);
  f.right(first.key); f.tick(); await f.settle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.mod.menu.row.key, "one");
  f.mod.close();
});

test("a menu or filter change cannot be displaced by a late automatic response", async () => {
  for (const action of ["pin", "filter", "project", "search", "close"]) {
    const gate = pending();
    const f = fixture(req => req.since ? gate.promise : { ...result, stamp: "a" });
    f.paint(); await f.settle(); f.paint(); f.tick();
    assert.equal(f.refresh.size, 0);
    if (action === "pin") { f.right("two"); f.click("session-pin"); }
    if (action === "filter") { f.click("sessions-filter"); f.click("filter-pi"); }
    if (action === "project") { f.move({ key: "next", cwd: "/next" }); f.paint(); }
    if (action === "search") { f.input.set_value("search"); f.expire(); }
    if (action === "close") f.mod.close();
    gate.resolve({ rows: [{ ...first, key: "wrong" }], stamp: "stale" });
    await f.settle();
    assert.ok(!f.mod.items.some(r => r.key === "wrong"));
    assert.notEqual(f.mod.auto.stamp, "stale");
    if (action !== "close") {
      f.paint();
      if (action === "search") assert.equal(f.refresh.size, 0);
      f.mod.close();
    }
    assert.equal(f.refresh.size, 0);
  }
});

test("a verified active row outside the short page is still reachable", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...first, id: "i" + i, key: "k" + i }));
  const gate = pending();
  const f = fixture(req => req.op === "running" ? gate.promise : req.before ?
    { rows: [first] } : { rows, before: ["2", "cursor"] });
  f.terminals.push(liveTerminal);
  f.paint(); await Promise.resolve();
  gate.resolve({ running }); await f.settle();
  assert.equal(f.mod.rows.length, 13);
  assert.equal(f.mod.live.get(first.key)?.address, "t1");
  f.mod.close();
});

test("status badges track Herdr without restarting the reader or reordering rows", async () => {
  const f = fixture(req => req.op === "running" ? { running } : undefined);
  f.terminals.push(liveTerminal);
  f.paint(); await f.settle();
  for (const status of ["working", "blocked", "done", "idle"]) {
    f.terminals[0] = { ...liveTerminal, status };
    f.paint();
    assert.equal(f.mod.live.get(first.key)?.status, status);
    assert.ok(f.labels.includes("t1"));
    assert.equal(f.labels.includes("Needs you"), status === "blocked");
    assert.equal(f.mod.live.has(second.key), false);
    assert.equal(f.mod.rows[0].key, first.key);
  }
  f.terminals.length = 0;
  f.paint();
  assert.equal(f.mod.live.size, 0);
  assert.deepEqual(f.requests.map(r => r.op), ["list", "running"]);
  f.mod.close();
});

test("late process matches cannot attach a badge to a new terminal", async () => {
  const gate = pending();
  const f = fixture(req => req.op === "running" ? gate.promise : undefined);
  f.terminals.push(liveTerminal);
  f.paint();
  f.terminals.length = 0;
  f.paint();
  gate.resolve({ running });
  await f.settle();
  assert.equal(f.mod.live.size, 0);
  f.mod.close();
});

test("clicking an open session rechecks its ID and only focuses the original address", async () => {
  const f = fixture(req => req.op === "running" ? { running } : undefined);
  f.terminals.push(liveTerminal);
  f.paint(); await f.settle(); f.paint();
  f.pick(first.key); f.pick(first.key); await f.settle();
  assert.deepEqual(f.jumps, ["t1"]);
  assert.deepEqual(f.launches, []);
  assert.equal(f.mod.preview, null);
  assert.deepEqual(f.requests.map(req => req.op), ["list", "running", "running"]);
  f.mod.close();
});

test("an in-place session switch during a click can only show a preview, never start a CLI", async () => {
  let response = running;
  const f = fixture(req => req.op === "running" ? { running: response } : undefined);
  f.terminals.push(liveTerminal);
  f.paint(); await f.settle(); f.paint();
  response = { t1: { agent: first.agent, id: "another" } };
  f.pick(first.key); await f.settle();
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(f.launches, []);
  assert.equal(f.mod.preview.row.key, first.key);
  assert.ok(!f.requests.some(req => req.op === "resume"));
  f.mod.close();
});

test("a delayed focus cannot pull the user back to a project they left", async () => {
  let wait = false;
  const gate = pending();
  const f = fixture(req => req.op === "running" ? (wait ? gate.promise : { running }) : undefined);
  f.terminals.push(liveTerminal);
  f.paint(); await f.settle(); f.paint();
  wait = true;
  f.pick(first.key); f.move({ key: "another", cwd: "/another" });
  gate.resolve({ running }); await f.settle();
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("a hidden panel stays idle, reopens after a cancelled load and does not rescan every render", async () => {
  const f = fixture();
  f.move(null); f.paint();
  f.move({ remote: true, key: "remote" }); f.paint();
  assert.equal(f.requests.length, 0);
  const local = { key: "win", cwd: "C:/Work" };
  f.move(local); f.paint(); f.move(null);
  await f.settle();
  f.move(local); f.paint(); await f.settle(); f.paint(); f.paint();
  assert.equal(f.requests.length, 2);
  assert.equal(f.mod.loading, false);
  assert.equal(f.mod.items.length, 2);
  f.mod.close();
});

test("the agent popover clears the hover card and leaves the list and selection intact on dismissal", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  const rows = f.mod.rows;
  f.hover(20); f.elapse(85); f.paint();
  assert.ok(f.mod.hoverCard);
  f.click("sessions-filter");
  assert.ok(f.nodes.has("filter-null") && f.nodes.has("filter-agy"));
  f.hover(55); f.elapse(90); f.paint();
  assert.equal(f.mod.hoverCard, null);
  f.click("sessions-filter");
  assert.ok(!f.nodes.has("filter-agy"));
  f.pick("one"); await f.settle(); f.paint();
  const state = f.mod.preview;
  f.click("sessions-filter"); f.click("filter-null");
  assert.equal(f.mod.rows, rows);
  assert.equal(f.mod.preview, state);
  assert.equal(f.requests.filter(r => r.op === "list").length, 1);
  f.mod.close();
});

test("project and agent filters, debounced query, and a late response from the previous project", async () => {
  const old = pending();
  const f = fixture(req => req.cwd === first.cwd ? old.promise : undefined);
  f.paint(); f.click("sessions-history");
  f.move({ cwd: "/work", key: "work" }); f.paint();
  old.resolve({ rows: [] });
  await f.settle(); f.paint();
  assert.equal(f.mod.items.length, 2);
  assert.equal(f.requests[1].scope, "project");
  f.click("sessions-all");
  f.click("sessions-filter"); f.click("filter-pi");
  f.input.set_value("du"); f.input.set_value("对话");
  assert.equal(f.timers.size, 1);
  f.expire(); await f.settle(); f.paint();
  const req = f.requests.at(-1);
  assert.equal(req.scope, "all");
  assert.equal(req.agent, "pi");
  assert.equal(req.query, "对话");
  assert.equal(req.cwd, "/work");
  f.click("sessions-clear"); f.expire(); await f.settle();
  assert.equal(f.requests.at(-1).query, "");
  f.mod.close();
});

test("Recent keeps literal hits visible through typing, backspace, submit and a slow full-text search", async () => {
  const gate = pending();
  const other = { ...second, title: "Review", cwd: "/work" };
  const body = { ...first, key: "three", id: "third", title: "Notes", match: "新的进展" };
  const f = fixture(req => req.op === "list" ? req.query ? gate.promise : { rows: [first, other] } : undefined);
  f.host.aliases = { "pi/second": "新 [A.*]" };
  const keys = () => Array.from(f.mod.rows, row => row.key);
  f.paint(); await f.settle(); f.paint();
  for (const [q, expected] of [["新", ["one", "two"]], ["新的", ["one"]], ["新", ["one", "two"]],
    ["[a.*]", ["two"]], ["/work", ["two"]], ["FIRSt", ["one"]], ["新的", ["one"]]]) {
    f.input.set_value(q); f.paint();
    assert.deepEqual(keys(), expected);
    assert.ok(!f.labels.includes("Searching…"));
  }
  f.elapse(99);
  assert.equal(f.requests.length, 1);
  f.submit(); f.paint();
  assert.deepEqual(keys(), ["one"]);
  assert.equal(f.requests.length, 2);
  assert.equal(f.mod.loading, true);
  f.pick("one");
  gate.resolve({ rows: [body, { ...first, title: "新的标题" }] });
  await f.settle(); f.paint();
  assert.deepEqual(keys(), ["three", "one"]);
  assert.equal(f.mod.rows[1].title, "新的标题");
  assert.equal(f.mod.preview.row.key, "one");
  assert.equal(f.mod.preview.page.messages[0].text, first.id);
  f.input.set_value("新的进"); f.input.set_value("新的进展"); f.paint();
  assert.deepEqual(keys(), ["three"]);
  f.input.set_value("no match"); f.paint();
  assert.deepEqual(keys(), []);
  f.pick("three");
  assert.equal(f.mod.preview, null);
  f.click("sessions-clear");
  assert.deepEqual(keys(), ["one", "two"]);
  assert.deepEqual(f.requests.map(req => req.op), ["list", "list", "preview"]);
  f.mod.close();
});

test("History keeps date groups through sparse scans without counting local matches towards the page", async () => {
  const more = pending(), cursor = ["42", "cursor"];
  const f = fixture(req => req.op !== "list" ? undefined : !req.query ? result :
    req.before ? more.promise : { rows: [first], before: cursor });
  const keys = () => Array.from(f.mod.rows, row => row.group || row.key);
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  f.input.set_value("新的"); f.paint();
  f.elapse(179); f.paint();
  assert.deepEqual(keys(), ["Today", "one", "two"]);
  f.elapse(1); await new Promise(resolve => setImmediate(resolve)); f.paint();
  assert.deepEqual(keys(), ["Today", "one", "two"]);
  assert.equal(f.requests.at(-1).limit, 99);
  assert.equal(f.requests.at(-1).before, cursor);
  assert.ok(f.requests.every(req => req.op === "list"));
  f.right("two");
  more.resolve({ rows: [] }); await f.settle(); f.paint();
  assert.deepEqual(keys(), ["Today", "one"]);
  assert.equal(f.mod.menu, null);
  assert.equal(f.mod.loading, false);
  f.mod.close();
});

test("pending local matches never cross a scope, filter, tab, refresh or host change", async () => {
  for (const action of ["scope", "filter", "history", "refresh", "host"]) {
    const f = fixture(req => req.query ? { rows: [] } : result);
    f.paint(); await f.settle(); f.paint();
    f.input.set_value("新的"); f.paint();
    assert.equal(f.mod.rows.length, 2);
    if (action === "scope") f.click("sessions-scope");
    if (action === "filter") { f.click("sessions-filter"); f.click("filter-pi"); }
    if (action === "history") f.click("sessions-history");
    if (action === "refresh") f.click("refresh-sessions");
    if (action === "host") { f.move({ key: "windows", windows: true, cwd: "/work" }); f.paint(); }
    assert.equal(f.mod.rows.length, 0, action);
    f.input.set_value("新"); f.paint();
    assert.equal(f.mod.rows.length, 0, action);
    f.expire(); await f.settle(); f.paint();
    assert.ok(f.labels.includes("No matching sessions"));
    f.mod.close();
  }
});

test("search adapts to typing speed and only submits the last edit in a burst", async () => {
  const f = fixture();
  const queries = () => f.requests.filter(r => r.op === "list").map(r => r.query);
  f.paint(); await f.settle();
  for (const [text, gap, delay] of [["d", 0, 180], ["du", 45, 100], ["对", 90, 140], ["对话", 132, 180]]) {
    f.advance(gap);
    f.input.set_value(text);
    assert.deepEqual([...f.timers].map(t => t.delay), [delay]);
  }
  assert.deepEqual(queries(), [""]);
  f.expire(); await f.settle();
  assert.deepEqual(queries(), ["", "对话"]);
  f.advance(600);
  f.input.set_value("对话 history");
  assert.equal([...f.timers][0].delay, 180);
  f.submit(); await f.settle();
  f.expire(); await f.settle();
  assert.deepEqual(queries(), ["", "对话", "对话 history"]);
  f.mod.close();
});

test("clearing an unfinished edit reloads an expired Recent page immediately and only once", async () => {
  for (const button of [false, true]) {
    const f = fixture();
    f.paint(); await f.settle();
    f.advance(4000);
    f.input.set_value("pending"); f.paint();
    if (button) f.click("sessions-clear");
    else f.input.set_value("");
    await f.settle();
    assert.equal(f.mod.items.length, result.rows.length);
    f.expire(); await f.settle();
    assert.deepEqual(f.requests.filter(r => r.op === "list").map(r => r.query), ["", ""]);
    f.mod.close();
  }
});

test("new input, clearing, leaving the project and closing retire only the running search", async () => {
  for (const action of ["input", "clear", "move", "close"]) {
    const delayed = pending();
    const f = fixture(req => req.query === "first" && req.cwd === first.cwd ? delayed.promise : undefined);
    f.paint(); await f.settle(); f.paint();
    f.input.set_value("first"); f.expire();
    assert.equal(f.requests.at(-1).cancel, "test-marker");
    assert.deepEqual(f.signals, []);
    if (action === "input") f.input.set_value("second");
    if (action === "clear") f.input.set_value("");
    if (action === "move") { f.move({ key: "work", cwd: "/work" }); f.paint(); }
    if (action === "close") f.mod.close();
    const path = "test/data/loopy-sessions-cancel-test-marker";
    assert.deepEqual(f.signals, [["create", path]]);
    delayed.resolve({ rows: [{ ...first, title: "obsolete" }] });
    f.expire(); await f.settle();
    assert.deepEqual(f.signals, [["create", path], ["remove", path]]);
    assert.ok(!f.mod.items.some(row => row.title === "obsolete"));
    if (action !== "close") f.mod.close();
  }
});

test("cancellation cleanup waits for mkdir and leaves a pre-existing directory alone", async () => {
  for (const success of [true, false]) {
    const creating = pending(), removed = [];
    const { searchSignal } = functionsFrom(reader, {
      randomUUID: () => "unique", appHome: () => "root",
      fs: { mkdir: () => creating.promise.then(() => { if (!success) throw Error("already exists"); }),
        async rmdir(path) { removed.push(path); } },
    }, ["searchSignal"]);
    const signal = searchSignal();
    signal.cancel();
    const finished = signal.finish();
    assert.equal(removed.length, 0);
    creating.resolve();
    await finished;
    assert.deepEqual(removed, success ? ["root/data/loopy-sessions-cancel-unique"] : []);
  }
});

test("one click previews without launching, handles a stale preview, expands and closes", async () => {
  const old = pending();
  const f = fixture(req => req.op === "preview" && req.id === first.id ? old.promise : undefined);
  f.mod.scroll.handle.height = 120;
  f.paint(); await f.settle(); f.paint();
  f.pick(first.key); f.pick(second.key);
  assert.equal(f.mod.preview.visible, true);
  assert.equal(f.timers.size, 0);
  f.expire(); old.resolve({ messages: [], total: 0 });
  await f.settle(); f.paint();
  assert.equal(f.mod.preview.page.messages[0].text, second.id);
  assert.equal(f.mod.preview.visible, true);
  assert.ok(!("title" in f.requests.at(-1)));
  f.click("session-expand");
  assert.ok(f.mod.expanded);
  f.click("session-close");
  assert.equal(f.mod.preview, null);
  assert.equal(f.launches.length, 0);
  f.mod.close();
});

test("the preview header keeps the conversation name and path when expanded, including a saved alias", async () => {
  const f = fixture();
  f.host.aliases = { "codex/first": "Check keyboard shortcuts" };
  f.paint(); await f.settle(); f.paint();
  f.pick(first.key); await f.settle(); f.paint();
  assert.equal(f.labels.filter(label => label === "Check keyboard shortcuts").length, 2);
  f.click("session-expand");
  assert.ok(f.labels.includes("Check keyboard shortcuts") && f.labels.includes(first.cwd));
  f.click("session-expand"); f.pick(second.key); await f.settle(); f.paint();
  f.click("session-expand");
  assert.ok(f.labels.includes(second.title));
  assert.ok(!f.labels.includes("Check keyboard shortcuts"));
  f.mod.close();
});

test("Add to Agent from the preview uses the same lazy session and search-hit collector", async () => {
  for (const search of [false, true]) {
    const f = fixture();
    f.paint(); await f.settle(); f.paint();
    if (search) { f.input.set_value("hit"); f.expire(); await f.settle(); f.paint(); }
    f.pick(first.key); await f.settle(); f.paint();
    if (search) f.click("session-expand");
    const count = f.requests.length;
    f.click("session-preview-attach"); await f.settle(); f.paint();
    assert.equal(f.mod.preview.row.key, first.key);
    assert.equal(f.mod.preview.selected.size, 0);
    if (search) {
      assert.equal(f.requests.at(-1).quote, "select");
      assert.equal(f.requests.at(-1).query, "hit");
      assert.ok(f.nodes.has("session-collect"));
    } else {
      assert.equal(f.requests.length, count);
      assert.ok(f.nodes.has("session-add-reference"));
    }
    assert.equal(f.overlays.length, 0);
    assert.equal(f.launches.length, 0);
    f.mod.close();
  }
});

test("a row above the split previews immediately without moving the list", async () => {
  const f = fixture();
  f.mod.scroll.handle.height = 600;
  f.paint(); await f.settle(); f.paint();
  f.pick(first.key);
  assert.equal(f.mod.preview.visible, true);
  assert.equal(f.timers.size, 0);
  await f.settle(); f.mod.close();
});

test("preview grip tracks zoom, clamps both panes, survives expand and resets without writing a setting", async () => {
  const storage = new Map(), f = fixture(undefined, storage);
  f.host.zoom = 2;
  f.paint(); await f.settle(); f.sizeBody(1228);
  assert.ok(!f.down.has("session-split"));
  f.pick(first.key); await f.settle(); f.paint();
  const preview = f.mod.preview;
  f.grip(500); f.drag(680);
  assert.equal(f.mod.listRatio, 0.6);
  f.drag(2400);
  assert.equal(f.mod.listRatio, 492 / 600);
  f.drag(-700);
  assert.equal(f.mod.listRatio, 108 / 600);
  f.drop(620);
  assert.equal(f.mod.listRatio, 0.55);
  assert.ok(!f.moves.has("session-split"));
  f.click("session-expand");
  assert.ok(!f.down.has("session-split"));
  f.click("session-expand");
  f.sizeBody(1628); f.grip(400); f.drag(560); f.drag(570, null);
  assert.equal(f.mod.listRatio, 0.65);
  assert.ok(!f.moves.has("session-split"));
  f.grip(400, 2);
  assert.equal(f.mod.listRatio, undefined);
  assert.equal(f.mod.preview, preview);
  assert.equal(storage.size, 0);
  assert.deepEqual(f.requests.map(r => r.op), ["list", "preview"]);
  f.mod.close();
});

test("the initial divider aligns with nearby row edges, including the footer, but a custom ratio stays exact", () => {
  const { splitLayout } = functionsFrom(main, { View: class {} }, ["splitLayout"]);
  const rows = [30, 48, 48, 48, 30, 48, 48];
  assert.equal(splitLayout(593, undefined, rows).list, 252);
  assert.equal(splitLayout(620, undefined, rows, 25).list, 277);
  assert.equal(splitLayout(593, 0.45, rows).list, 261);
});

test("resizing never collapses a short panel and a double-click landing on the grip still resumes", async () => {
  const { splitLayout } = functionsFrom(main, { View: class {} }, ["splitLayout"]);
  for (const ratio of [0, 1]) {
    const layout = splitLayout(174, ratio);
    assert.equal(layout.list, 80);
    assert.equal(layout.details, 80);
  }
  const f = fixture();
  f.paint(); await f.settle(); f.sizeBody(174);
  f.pick(second.key); f.paint(); f.grip(86, 2); await f.settle();
  assert.deepEqual(f.launches, [second.key]);
  assert.ok(!f.moves.has("session-split"));
  f.mod.close();
});

test("a double-click over the new split resumes the clicked row without activating its new button", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  f.pick(second.key); f.paint();
  assert.equal(f.mod.preview.visible, true);
  assert.equal(f.timers.size, 0);
  f.pressDetails(2); f.click("session-mark", 2); await f.settle();
  assert.deepEqual(f.launches, [second.key]);
  assert.equal(f.mod.done.size, 0);
  f.pressDetails(1); f.click("session-mark");
  assert.equal(f.mod.done.size, 1);
  f.mod.close();
});

test("the native hover card stays behind a message dialog and returns on the next pointer move", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  f.hover(15); f.paint();
  assert.equal(f.mod.hoverKey, "one");
  const overlay = new f.mod.constructor();
  f.host.props = { overlay: "composer", agentMessage: { text: "sample" } };
  overlay.init({});
  f.host.props = {};
  f.paint();
  assert.equal(f.mod.hoverKey, null);
  f.hover(60); f.paint(); f.expire(); await f.settle();
  assert.equal(f.mod.hoverKey, null);
  overlay.close();
  f.hover(60); f.paint();
  assert.equal(f.mod.hoverKey, "two");
  f.mod.close();
});

test("Recent fills visible subtitles after first paint on the idle reader, then reuses them across tabs", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...first, key: String(i), id: String(i) }));
  const f = fixture(req => req.op === "list" ? { rows } : { latest: { 0: { role: "assistant", text: "ready" } } });
  const reader = f.mod.reader, request = reader.request.bind(reader);
  reader.canPrefetch = () => true;
  const flags = [];
  reader.request = (where, req, opts) => {
    if (req.op === "latest") flags.push(opts.idleOnly);
    return request(where, req);
  };
  f.paint(); await f.settle(); f.paint();
  assert.deepEqual(f.requests.map(r => r.op), ["list"]);
  assert.equal(f.requests[0].latestLimit, undefined);
  f.elapse(100); assert.deepEqual(flags, []);
  f.elapse(100); await f.settle(); f.paint();
  assert.deepEqual(flags, [true]);
  assert.deepEqual(Array.from(f.requests.at(-1).rows, r => r.key), ["0", "1", "2", "3"]);
  assert.deepEqual(f.labels.slice(f.labels.indexOf("ready") - 2, f.labels.indexOf("ready") + 1), ["project", " · ", "ready"]);
  f.click("sessions-inbox"); f.click("sessions-recent"); f.elapse(200); await f.settle(); f.paint();
  assert.ok(f.labels.includes("ready"));
  assert.deepEqual(flags, [true]);
  f.mod.close();
});

test("a preview, a hidden window or an open menu cancels idle Recent work", async () => {
  for (const action of ["preview", "hidden", "menu"]) {
    const f = fixture();
    f.mod.reader.canPrefetch = () => true;
    f.paint(); await f.settle(); f.paint();
    if (action === "preview") f.pick("one");
    if (action === "hidden") f.host.visible = false;
    if (action === "menu") f.right("one");
    f.elapse(300); await f.settle();
    assert.ok(!f.requests.some(req => req.op === "latest"));
    f.mod.close();
  }
});

test("Recent delays the first card, then follows each row immediately without reading skipped pages", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...first, id: String(i), key: String(i), title: "Row " + i }));
  const f = fixture(req => req.op === "list" ? { rows } : req.op === "latest" ? { latest: {} } : undefined);
  f.mod.scroll.handle.height = 600;
  f.paint(); await f.settle(); f.paint();
  const cards = () => {
    f.paint();
    return rows.filter(row => f.labels.filter(label => label === row.title).length > 1).map(row => row.key);
  };
  for (let i = 0; i < rows.length; i++) {
    f.hover(15 + i * 48); f.elapse(10);
    assert.deepEqual(cards(), []);
  }
  assert.deepEqual(f.requests.map(r => r.op), ["list"]);
  // Ten milliseconds have already elapsed over this row.
  f.hover(16 + 11 * 48); f.elapse(70);
  assert.deepEqual(cards(), ["11"]);
  for (let i = 10; i >= 0; i--) {
    f.hover(15 + i * 48);
    assert.deepEqual(cards(), [String(i)]);
    f.elapse(15);
  }
  f.elapse(55);
  assert.deepEqual(cards(), ["0"]);
  f.elapse(100); await f.settle();
  assert.deepEqual(f.requests.filter(r => r.op === "preview").map(r => r.key), ["0"]);
  f.leave(); f.elapse(200);
  assert.deepEqual(cards(), []);
  f.mod.close();
});

test("an open card follows a stationary pointer during scrolling without waiting for a summary", async () => {
  const batch = pending();
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...first, id: String(i), key: String(i), title: "Row " + i }));
  const f = fixture(req => req.op === "list" ? { rows } : req.op === "latest" ? batch.promise : undefined);
  f.paint(); await f.settle(); f.paint();
  f.hover(20); f.elapse(95); f.paint();
  for (const i of [1, 3, 6, 8]) {
    f.wheel(20, 48 * i); f.paint();
    assert.equal(f.labels.filter(s => s === "Row " + i).length, 2);
    f.elapse(20);
  }
  assert.deepEqual(f.requests.map(r => r.op), ["list", "latest"]);
  f.wheel(20, 48, true); f.elapse(20); f.paint();
  assert.equal(f.labels.filter(s => s === "Row 1").length, 2);
  f.leave(); batch.resolve({ latest: {} }); await f.settle(); f.elapse(200); f.paint();
  assert.equal(f.mod.hoverCard, null);
  assert.equal(f.requests.length, 2);
  f.mod.close();
});

test("a wheel burst reads summaries at the final offset and never opens a preview for a skipped row", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...first, id: String(i), key: String(i), title: "Row " + i }));
  const f = fixture(req => req.op === "list" ? { rows } : req.op === "latest" ? { latest: {} } : undefined);
  f.paint(); await f.settle(); f.paint();
  for (let i = 0; i < 9; i++) {
    f.wheel(15, i * 48, true); f.elapse(15); await f.settle(); f.paint();
    assert.equal(f.labels.filter(s => s.startsWith("Row ")).length, rows.length);
  }
  assert.deepEqual(f.requests.map(r => r.op), ["list"]);
  f.elapse(90); await f.settle(); f.paint();
  assert.equal(f.labels.filter(s => s === "Row 8").length, 2);
  const reads = f.requests.filter(r => r.op === "latest");
  assert.equal(reads.length, 1);
  assert.ok(reads[0].rows.some(r => r.key === "8"));
  assert.ok(!reads[0].rows.some(r => r.key === "0"));
  f.hover(65); f.elapse(20); f.leave(); f.elapse(200);
  assert.ok(f.requests.every(r => r.op !== "preview"));
  f.mod.close();
});

test("sliding across rows changes the visible card without clicks or waiting for a previous read", async () => {
  const rows = [first, second, { ...first, id: "third", key: "three", title: "third" }];
  const page = pending(), batch = pending();
  const f = fixture(req => req.op === "list" ? { rows } : req.op === "latest" ? batch.promise :
    req.op === "preview" && req.key === first.key ? page.promise : undefined);
  f.paint(); await f.settle(); f.paint();
  f.hover(15); f.elapse(160); f.paint();
  f.hover(60); f.elapse(160); f.paint();
  f.hover(103); f.elapse(160); f.paint();
  assert.equal(f.mod.hoverKey, "three");
  assert.equal(f.labels.filter(s => s === "third").length, 2);
  assert.equal(f.mod.preview, null);
  assert.deepEqual(f.requests.filter(r => r.op === "preview").map(r => r.key), ["one"]);
  assert.equal(f.requests.filter(r => r.op === "latest").length, 1);
  page.resolve({ total: 1, messages: [{ role: "assistant", text: "old message" }] });
  batch.resolve({ latest: { one: { role: "assistant", text: "old message" },
    three: { role: "assistant", text: "newest message" } } });
  await f.settle(); f.paint();
  assert.deepEqual(f.requests.filter(r => r.op === "preview").map(r => r.key), ["one", "three"]);
  assert.equal(f.labels.filter(s => s === "newest message").length, 2, "row and active glance");
  assert.equal(f.labels.filter(s => s === "old message").length, 1, "row only");
  f.leave(); f.paint();
  assert.equal(f.mod.hoverKey, null);
  assert.equal(f.labels.filter(s => s === "newest message").length, 1, "leave the row summary in place");
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("a three-line wheel tick moves just under one Recent row without shrinking the rows", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  assert.match(f.host.wheelLine, /^\d+px$/);
  const distance = parseFloat(f.host.wheelLine) * 3;
  assert.equal(distance, 39);
  assert.deepEqual(Array.from(f.mod.heights), [48, 48]);
  f.click("sessions-history"); await f.settle(); f.paint();
  assert.equal(parseFloat(f.host.wheelLine) * 3, distance);
  assert.deepEqual(Array.from(f.mod.heights), [30, 48, 48]);
  f.mod.close();
});

test("wheel motion retargets in GPUI, keeps its buffer bounded and leaves pixel input alone", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...first, id: String(i), key: String(i) }));
  const f = fixture(req => req.op === "list" ? { rows } : undefined);
  f.paint(); await f.settle(); f.paint();
  const { scroll } = f.mod;
  assert.equal(f.host.motion[0], "top");
  assert.ok(f.host.motion[1].duration > 0 && f.host.motion[1].duration <= 100);
  f.wheel(20, 39, false, -3); f.paint();
  assert.equal(f.host.glideTop, -39);
  f.elapse(25); f.wheel(20, 78, false, -3); f.paint();
  assert.equal(f.host.glideTop, -78);
  f.elapse(20); f.wheel(20, 39, false, 3); f.paint();
  assert.equal(f.host.glideTop, -39);
  f.wheel(20, 48.5); f.paint();
  assert.equal(f.host.glideTop, -39);
  f.wheel(20, 55, false, -0.5); f.paint();
  assert.equal(f.host.glideTop, -39);
  f.wheel(20, 510, false, -3); f.paint();
  assert.equal(f.host.glideTop, -39);
  f.elapse(130);
  for (let i = 1; i <= 12; i++) f.wheel(20, 510 + i * 39, false, -3);
  f.paint();
  assert.ok(Math.abs(f.host.glideTop + 39) <= scroll.buffer);
  f.click("sessions-history"); await f.settle(); f.paint();
  const start = f.host.glideTop;
  f.wheel(20, 39, false, -3); f.paint();
  assert.equal(f.host.glideTop, start - 39);
  f.mod.close();
});

test("buffer rows do not change native scroll range, reveal positions or clicks during motion", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...first, id: String(i), key: String(i) }));
  const f = fixture(req => req.op === "list" ? { rows } : undefined);
  f.paint(); await f.settle(); f.paint();
  const { scroll } = f.mod;
  f.wheel(20, 39, false, -3); f.paint();
  // The pointer is 20px into the viewport while the list is still 30px
  // below its destination. At the destination it would hit the second row.
  f.press(20 - 30); f.pick("0"); await f.settle(); f.paint();
  assert.equal(f.mod.preview.row.key, "0");
  assert.deepEqual(f.requests.filter(r => r.op === "preview").map(r => r.key), ["0"]);
  f.click("sessions-history"); await f.settle(); f.paint();
  const { sizes, keys } = f.host;
  assert.equal(sizes.reduce((n, h) => n + h, 0) - scroll.handle.viewport_size().height, 30 + 30 * 48 - 150);
  assert.deepEqual(keys.slice(1, -1), Array.from(f.mod.rows, r => r.key));
  scroll.scroll_to_item(8);
  assert.equal(sizes.slice(0, f.host.reveal.index).reduce((n, h) => n + h, 0), 30 + 7 * 48);
  scroll.scroll_to_item(12, "center");
  assert.equal(keys[f.host.reveal.index], f.mod.rows[12].key);
  assert.equal(f.host.reveal.strategy, "center");
  scroll.scroll_to_item(0);
  assert.equal(f.host.reveal.index, 0);
  f.mod.close();
});

test("wheel follows a fixed pointer immediately and corrects deferred layout without warming skipped rows", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...first, key: String(i), id: String(i) }));
  const f = fixture(req => req.op === "list" ? { rows } : { latest: {} });
  f.paint(); await f.settle(); f.paint();
  f.hover(16);
  for (const i of [1, 2, 3, 8, 5, 4, 0]) {
    f.wheel(16, i * 48);
    assert.equal(f.mod.hoverKey, String(i));
    f.expire(); await f.settle(); f.paint();
    assert.equal(f.mod.hoverKey, String(i));
  }
  f.wheel(16, 48, true); f.wheel(16, 96, true); f.expire();
  assert.equal(f.mod.hoverKey, "2");
  f.wheel(16, 144, true); f.hover(60); f.expire();
  assert.equal(f.mod.hoverKey, "4");
  f.wheel(16, 48); f.leave(); f.expire();
  assert.equal(f.mod.hoverKey, null);
  assert.equal(f.mod.preview, null);
  assert.ok(f.requests.every(req => ["list", "latest"].includes(req.op)));
  assert.deepEqual(f.launches, []);
  assert.deepEqual(f.jumps, []);
  f.mod.close();
});

test("the hovered ellipsis opens the row menu without picking, warming or replacing a locked preview", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  f.hover(15); f.elapse(85); await f.settle(); f.paint();
  const count = f.requests.length;
  f.press(15, 49); f.pick("one"); f.paint();
  assert.equal(f.mod.menu.row.key, "one");
  assert.ok(f.nodes.has("session-attach") && f.nodes.has("session-toggle"));
  assert.equal(f.mod.preview, null);
  assert.equal(f.requests.length, count);
  f.click("session-preview"); await f.settle(); f.paint();
  const locked = f.mod.preview;
  f.hover(63); f.paint();
  assert.equal(f.mod.hoverCard, null);
  assert.equal(f.mod.actionKey, "two");
  f.press(63, 49); f.pick("one"); f.paint();
  assert.equal(f.mod.preview, locked);
  assert.equal(f.mod.menu, null, "discard a release on a different row");
  f.hover(63); f.paint(); f.press(63, 49); f.pick("two"); f.paint();
  assert.equal(f.mod.menu.row.key, "two");
  assert.equal(f.mod.preview, locked);
  assert.deepEqual(f.requests.filter(r => r.op === "preview").map(r => r.key), ["one"]);
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("the ellipsis accounts for the address and status, and only handles the title line", async () => {
  const f = fixture(req => req.op === "running" ? { running } : undefined);
  f.terminals.push({ ...liveTerminal, created: 300 });
  f.paint(); await f.settle(); f.paint();
  f.hover(45); f.elapse(85); f.paint();
  f.press(45, 67); f.pick("one"); f.paint();
  assert.ok(f.nodes.has("session-delegate"));
  assert.deepEqual(f.jumps, []);
  f.click("session-preview"); await f.settle(); f.paint();
  f.hover(145); f.paint(); f.press(145, 49); f.pick("two"); await f.settle(); f.paint();
  assert.equal(f.mod.preview.row.key, "two");
  assert.equal(f.mod.menu, null);
  f.mod.close();
});

test("a clicked preview ignores pointer moves and wheel corrections until closed, without warming other rows", async () => {
  const f = fixture(req => req.op === "latest" ? { latest: { two: { role: "assistant", text: "next answer" } } } : undefined);
  f.paint(); await f.settle(); f.paint();
  f.wheel(15, 0, true);
  f.pick(first.key); await f.settle(); f.paint();
  const clicked = f.mod.preview;
  const before = f.requests.length;
  f.hover(60); f.expire(); await f.settle(); f.paint();
  f.wheel(15, 48); f.wheel(15, 0, true); f.expire(); await f.settle(); f.paint();
  assert.equal(f.requests.length, before);
  assert.equal(f.mod.hoverKey, null);
  assert.ok(!f.labels.includes("next answer"));
  assert.ok(f.nodes.has("session-resume"));
  assert.ok(f.labels.includes(first.id));
  f.leave(); f.paint();
  assert.equal(f.mod.preview, clicked);
  f.click("session-close");
  f.hover(60); f.expire(); await f.settle(); f.paint();
  assert.equal(f.mod.hoverKey, second.key);
  assert.ok(f.labels.includes("next answer"));
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("Escape closes only the focused preview, resets double-click and restores hover while loading", async () => {
  const pendingPage = pending();
  const f = fixture(req => req.op === "preview" && req.key === first.key ? pendingPage.promise : undefined);
  f.paint(); await f.settle(); f.paint();
  f.pick(first.key); f.paint();
  f.hover(60); f.expire(); f.paint();
  assert.equal(f.mod.hoverKey, null);
  f.click("session-expand");
  f.key("enter");
  assert.ok(f.mod.expanded);
  f.blur(); f.key("escape");
  assert.ok(f.mod.expanded);
  f.pressDetails(1); f.key("escape");
  assert.equal(f.mod.preview, null);
  assert.equal(f.mod.expanded, false);
  f.hover(60); f.paint();
  assert.equal(f.mod.hoverKey, second.key);
  pendingPage.resolve({ total: 1, messages: [{ role: "user", text: "late" }] });
  await f.settle(); f.paint();
  assert.equal(f.mod.preview, null);
  f.pick(first.key); await f.settle(); f.paint();
  assert.ok(f.labels.includes("late"));
  assert.deepEqual(f.launches, []);
  f.key("escape");
  assert.equal(f.mod.preview, null);
  f.mod.close();
});

test("only a settled hover warms an initial preview, and a click shares its in-flight read", async () => {
  const gate = pending();
  const f = fixture(req => req.op === "preview" ? gate.promise : undefined);
  f.paint(); await f.settle(); f.paint();
  f.hover(20); f.scrollTo(0); f.expire();
  assert.equal(f.requests.length, 1);
  f.hover(20); f.hover(60); f.elapse(160);
  assert.equal(f.requests.at(-1).id, second.id);
  assert.equal(f.mod.preview, null);
  f.press(60); f.pick(second.key);
  gate.resolve({ total: 1, messages: [{ role: "user", text: "ok" }] });
  await f.settle(); f.paint();
  assert.equal(f.mod.preview.page.total, 1);
  f.click("session-close"); f.pick(second.key); await f.settle(); f.paint();
  assert.equal(f.requests.filter(r => r.op === "preview").length, 1);
  f.mod.pages.get(second.key).at -= 5100;
  f.click("session-close"); f.pick(second.key); await f.settle(); f.paint();
  assert.equal(f.requests.filter(r => r.op === "preview").length, 2);
  f.move({ key: "other", cwd: "/other" }); f.paint(); await f.settle();
  assert.equal(f.mod.pages.size, 0);
  assert.equal(f.mod.preview, null);
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("pressing does not navigate, and release reuses only the corresponding recent verification", async () => {
  const f = fixture(req => req.op === "running" ? { running } : undefined);
  f.terminals.push(liveTerminal);
  f.paint(); await f.settle(); f.paint();
  f.press(20); await f.settle();
  assert.deepEqual(f.jumps, []);
  f.pick(first.key); await f.settle();
  assert.deepEqual(f.jumps, ["t1"]);
  assert.equal(f.requests.filter(r => r.op === "running").length, 2);
  f.press(20); f.mod.pressed.at -= 500; f.pick(first.key); await f.settle();
  assert.equal(f.requests.filter(r => r.op === "running").length, 4);
  f.press(20); f.terminals[0] = { ...liveTerminal, pid: 100 };
  f.pick(first.key); await f.settle();
  assert.equal(f.requests.filter(r => r.op === "running").length, 6);
  f.mod.close();
});

test("a warm jump checks at click time, including expired checks and in-place session switches", async () => {
  for (const stale of [false, true]) {
    const gate = pending();
    let confirmed = 0;
    const f = fixture(req => req.op === "running" ? { running } : undefined, undefined, (_, refs) => ({
      signature: JSON.stringify(refs), task: gate.promise,
      confirm() {
        confirmed++;
        gate.resolve();
        return stale ? null : { running: { t1: { agent: first.agent, id: "switched" } } };
      },
    }));
    f.terminals.push(liveTerminal);
    f.paint(); await f.settle(); f.paint();
    f.hover(20); f.elapse(160); f.press(20);
    assert.equal(confirmed, 0);
    assert.deepEqual(f.jumps, []);
    f.pick(first.key); await f.settle();
    assert.equal(confirmed, 1);
    assert.deepEqual(f.jumps, stale ? ["t1"] : []);
    assert.deepEqual(f.launches, []);
    if (!stale) assert.equal(f.mod.preview.row.key, first.key);
    f.mod.close();
  }
});

test("double-click resumes once, including while the first preview is still loading", async () => {
  const f = fixture();
  f.paint(); await f.settle(); f.paint();
  f.pick(first.key); f.pick(first.key); f.pick(first.key);
  await f.settle(); f.expire(); f.paint();
  f.click("session-resume"); await f.settle();
  assert.deepEqual(f.launches, [first.key]);
  assert.equal(f.requests.filter(req => req.op === "resume").length, 1);
  f.mod.close();
});

test("a pending launch is cancelled after closing the preview or changing project", async () => {
  for (const move of [false, true]) {
    const gate = pending();
    const f = fixture(req => req.op === "resume" ? gate.promise : undefined);
    f.paint(); await f.settle(); f.paint();
    f.pick(first.key); f.expire(); await f.settle(); f.paint();
    f.click("session-resume");
    if (move) f.move({ key: "another", cwd: "/other" });
    else f.click("session-close");
    gate.resolve({ ready: true }); await f.settle();
    assert.equal(f.launches.length, 0);
    f.mod.close();
  }
});

test("partial scans advance their cursor and Show more adds distinct rows", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...first, key: String(i) }));
  const f = fixture(req => !req.before ? { rows: [], before: ["3", "cursor"] }
    : req.before[0] === "3" ? { rows, before: ["2", "last"] } : { rows: [rows[0], second] });
  f.paint(); f.click("sessions-history"); await f.settle(); f.paint();
  assert.equal(f.mod.items.length, 100);
  f.click("session-more");
  await f.settle(); f.paint();
  assert.equal(f.mod.items.length, 101);
  assert.equal(f.nodes.has("session-more"), false);
  f.mod.close();
});

test("Add to Agent collects only the checked turns across pages in order, without a cached excerpt", async () => {
  const answer = "x".repeat(3400) + " end of answer";
  const f = fixture(req => {
    if (req.op !== "preview") return;
    if (!req.quote) return { messages: [{ role: "assistant", text: "cached excerpt" }], start: 1, total: 3 };
    assert.equal(req.quote, "select");
    return req.start === 0 ? { messages: [{ role: "user", text: "review this" }], total: 3, start: 0, later: 1 }
      : { messages: [{ role: "assistant", text: answer }, { role: "user", text: "private next question" }],
        total: 3, start: 1, earlier: 0 };
  });
  f.paint(); await f.settle(); f.paint();
  f.pick(first.key); await f.settle(); f.paint();
  f.right(first.key); f.click("session-attach"); await f.settle(); f.paint();
  assert.equal(f.mod.expanded, true);
  f.click("session-mode-messages"); await f.settle(); f.paint();
  f.click("session-collect");
  assert.equal(f.overlays.length, 0);
  f.click("session-select-1");
  f.click("session-select-2"); f.click("session-select-2");
  f.click("session-earlier"); await f.settle(); f.paint();
  f.click("session-select-0");
  assert.ok(f.labels.includes("Add (2)"));
  f.click("session-collect");
  const items = f.overlays[0].props.agentMessage.attachments;
  assert.deepEqual(Array.from(items, i => i.text), ["review this", answer]);
  assert.match(items[1].source, /Codex #2/);
  assert.doesNotMatch(JSON.stringify(f.overlays), /cached excerpt|private next|新的对话/);
  assert.equal(f.mod.expanded, false);
  assert.deepEqual(f.launches, []);
  f.mod.close();
});

test("Add Latest Reply reads only on demand and drops changed locations or missing answers", async () => {
  for (const mode of ["ok", "move", "no answer"]) {
    const gate = pending();
    const f = fixture(req => req.quote === "latest" ? gate.promise : undefined);
    f.paint(); await f.settle(); f.paint(); f.right(first.key);
    assert.ok(f.requests.every(req => !req.quote));
    f.click("session-latest");
    assert.equal(f.requests.at(-1).id, first.id);
    if (mode === "move") f.move({ key: "elsewhere", cwd: "/new" });
    gate.resolve({ start: 9, messages: [{ role: mode === "no answer" ? "user" : "assistant", text: "complete reply" }] });
    await f.settle();
    assert.equal(f.overlays.length, mode === "ok" ? 1 : 0);
    if (mode === "ok") {
      const [item] = f.overlays[0].props.agentMessage.attachments;
      assert.equal(item.text, "complete reply");
      assert.equal(item.label, "Codex #10");
    }
    if (mode === "no answer") assert.match(f.mod.error, /No assistant/);
    f.mod.close();
  }
});

test("Session mode is lazy and only a confirmed reference attaches the frozen range", async () => {
  for (const cancel of [false, true]) {
    const gate = pending();
    const f = fixture(req => req.op === "reference" ? gate.promise : undefined);
    f.paint(); await f.settle(); f.paint();
    f.right(first.key); f.click("session-attach");
    assert.ok(f.labels.includes("Session") && f.labels.includes("Messages"));
    assert.ok(!f.requests.some(r => r.op === "reference" || r.quote));
    f.click("session-add-reference"); f.click("session-add-reference");
    assert.equal(f.requests.filter(r => r.op === "reference").length, 1);
    if (cancel) f.click("session-close");
    gate.resolve({ command: "session_ref.py token", grant: { token: "token", count: 4, expires: 2000000000 } });
    await f.settle(); f.paint();
    assert.equal(f.overlays.length, cancel ? 0 : 1);
    if (!cancel) {
      const [item] = f.overlays[0].props.agentMessage.attachments;
      assert.equal(item.origin.start, 3);
      assert.equal(item.origin.snapshot.token, undefined);
      assert.equal(item.origin.row.id, first.id);
      assert.equal(item.text, undefined);
      assert.equal(item.grant.count, 4);
      assert.ok(!JSON.stringify(f.overlays).includes(first.title));
    }
    f.mod.close();
  }
});

test("a search opens Messages at the hit, restores UTF-16 selections and quotes only the excerpt", async () => {
  const value = "🧩中文🙂最后一行";
  const msg = { text: "…命中…", role: "assistant", unavailable: true, match: 48001, matchLength: 2, anchor: "unique" };
  const f = fixture(req => {
    if (req.quote === "select") return { messages: [msg], start: 248, total: 250 };
    if (req.quote === "source")
      return { start: req.start, offset: 48000, role: msg.role, anchor: msg.anchor, text: value, length: 48008 };
  });
  f.paint(); await f.settle(); f.paint();
  f.input.set_value("中文"); f.submit(); await f.settle(); f.paint();
  f.right(first.key); f.click("session-attach"); await f.settle(); f.paint();
  assert.equal(f.requests.at(-1).query, "中文");
  f.click("session-select-248"); await f.settle(); f.paint();
  assert.equal(f.requests.at(-1).match, 48001);
  assert.equal(f.host.editor.readonly, true);
  assert.equal(f.host.editor.selection.start, 2);
  assert.equal(f.host.editor.selection.end, 4);
  f.host.editor.selection = { start: 2, end: 5 };
  f.click("source-quote");
  assert.ok(f.labels.includes("Select text in the message first."));
  f.host.editor.selection = { start: 2, end: 6 };
  f.click("source-quote");
  assert.ok(f.host.editor.released);
  assert.ok(f.labels.includes("中文🙂"));
  assert.ok(f.labels.some(l => /^[1-9]\d+ \/ 12000$/.test(l)));
  f.click("session-open-248"); await f.settle(); f.paint();
  assert.equal(f.requests.at(-1).offset, 48000);
  assert.equal(f.requests.at(-1).match, undefined);
  assert.equal(f.host.editor.selection.end, 6);
  f.click("source-back"); f.click("session-collect");
  const [item] = f.overlays[0].props.agentMessage.attachments;
  assert.equal(item.text, "中文🙂");
  assert.equal(item.origin.anchor, "unique");
  assert.equal(item.origin.offset, 48000);
  assert.doesNotMatch(JSON.stringify(f.overlays), /最后一行|命中|🧩/);
  f.mod.close();
});

test("Add turn fetches the previous page's question and preserves any other checked messages", async () => {
  const a = { role: "assistant", text: "answer", anchor: "a" };
  const q = { role: "user", text: "question", anchor: "q" };
  const f = fixture(req => req.quote === "select" ? { start: 10, total: 12, messages: [a, { ...q, text: "later" }] }
    : req.quote === "pair" ? { start: 9, messages: [q, a] } : undefined);
  f.paint(); await f.settle(); f.paint();
  f.right(first.key); f.click("session-attach"); f.click("session-mode-messages"); await f.settle(); f.paint();
  f.click("session-select-11"); f.click("session-pair-10"); await f.settle();
  assert.equal(f.requests.at(-1).anchor, "a");
  const items = f.overlays[0].props.agentMessage.attachments;
  assert.deepEqual(Array.from(items, i => i.text), ["question", "answer", "later"]);
  f.mod.close();
});

test("the picker budgets formatting too and retains an over-limit selection for editing", async () => {
  const f = fixture(req => req.quote === "select" ? { start: 0, total: 1,
    messages: [{ role: "assistant", text: "x".repeat(11999), anchor: "x" }] } : undefined);
  f.paint(); await f.settle(); f.paint();
  f.right(first.key); f.click("session-attach"); f.click("session-mode-messages"); await f.settle(); f.paint();
  f.click("session-select-0"); f.click("session-collect");
  assert.equal(f.overlays.length, 0);
  assert.ok(f.labels.some(l => l.includes("Over by")));
  f.click("session-select-0");
  assert.ok(f.labels.includes("0 / 12000"));
  f.mod.close();
});
