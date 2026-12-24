import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { events, functionsFrom } from "./mod-view.mjs";

const mod = name => new URL("../mods/loopy-sessions/" + name + ".js", import.meta.url);
const plain = data => JSON.parse(JSON.stringify(data));
const target = { address: "t7", key: "one", name: "review", agent: "codex", pid: 123,
  created: 123456, foreground: 456, id: "session", cwd: "/repo" };

function dialog(options = {}) {
  const { cx, settle } = events();
  const cli = [], reads = [], notices = [], closed = [], labels = [], handlers = {}, clicks = new Map();
  const settings = { wsl: options.windows ? null : "Ubuntu" };
  const state = { text: "", focused: 0, released: 0 };
  const input = {
    value: () => state.text, focus: () => state.focused++, release: () => state.released++,
    on: (name, cb) => { handlers[name] = cb; },
    set_value: text => { state.text = text; handlers.change?.({}, cx); },
  };
  const term = { address: "t7", pid: 123, created: 123456, agent: "codex", status: "idle",
    cwd: "/repo", foreground: { name: "codex", pid: 456 } };
  const terminals = options.terminals ?? [term];
  const running = { t7: { agent: "codex", id: "session" } };
  const core = { ...term, foreground: { ...term.foreground }, state: "live", created_ms: term.created, turn: 0,
    status: { app: "codex", state: "idle" } };
  function element() {
    let id;
    const el = new Proxy({}, { get: (_, method) => (...args) => {
      if (method === "id") id = args[0];
      if (method === "when" && args[0]) args[1](el);
      if (method === "on_click") clicks.set(id, args[0]);
      if (method === "on_item_click") state.selectItem = args[0];
      if (method === "child" && typeof args[0] === "string") labels.push(args[0]);
      return el;
    } });
    return el;
  }
  const jobs = [];
  const host = {
    ...functionsFrom(mod("delegations"), { randomUUID, [Symbol.for("loopy-sessions.delegations")]: jobs },
      ["delegation", "remember"]),
    ...functionsFrom(mod("delegate"), {
      appHome: () => "C:\\Users\\Loopy Test\\.config\\herdr-app",
      exec: async (exe, args) => {
        state.onProbe?.();
        if (exe === "py") return { code: 0, stdout: "1\n" };
        assert.equal(exe, "wslpath");
        assert.equal(args[0], "-u");
        return { code: 0, stdout: "/mnt/c" + args[1].slice(2).replaceAll("\\", "/") };
      },
    }, ["delegatePrompt", "peerCommand"]),
    startRelay: options.relay,
    checking: () => false, window: Object.assign(() => ({ platform: "windows" }),
      { viewport_size: () => ({ width: 1280, height: 816 }) }), settings: () => settings,
    localTerminals: () => terminals, closeOverlay: id => closed.push(id), notify: info => notices.push(info),
    read: async (_, req) => { reads.push(plain(req)); return options.read?.(req) ?? { running }; },
    hc: async args => {
      cli.push(plain(args));
      if (args[0] === "get") {
        await Promise.resolve();
        const raw = options.cores?.[args[2]] ?? core;
        const stdout = JSON.stringify(raw);
        options.afterGet?.(raw);
        return { code: 0, stdout };
      }
      const turn = options.cores?.[args.at(-2)]?.turn ?? core.turn;
      return options.send?.(args.at(-2)) ?? { code: 0, stdout: JSON.stringify({ turn, started: true }) };
    },
    TextareaState: { new: opts => { state.text = opts.value ?? ""; return input; } },
    Scrollbar: { vertical: element },
    v_virtual_list(_id, count, _height, key, render) {
      const start = Math.min(state.first ?? 0, count - 3);
      render({ start, end: start + 3 });
      state.key = key;
      return element();
    },
    Textarea: { new: element }, div: element, image: element, svg: element, h_flex: element, v_flex: element,
  };
  const opened = [];
  const reader = functionsFrom(mod("reader"), { ...host, spaces: () => options.spaces || [], panes: () => options.panes || [],
    reportedAgents: () => options.reports || [] }, ["agents", "environment", "liveRows", "identities", "projectAddresses"]);
  const draft = options.draft || functionsFrom(mod("draft"), { ...host, ...reader,
    window: { viewport_size: () => ({ width: 800, height: 600 }) },
    openOverlay: spec => { opened.push(plain(spec)); return "overlay-" + opened.length; },
  }, ["collapseDraft", "receiveDraft", "compose", "draftBudget", "DraftButton"]);
  const { AgentMessage } = functionsFrom(mod("message"), {
    ...host, ...reader, ...draft,
    ...functionsFrom(mod("source"), { ...host, ...reader, Editor: { new: element },
      EditorState: { new: opts => ({ focus() { state.editor = opts; }, release() { state.releasedEditor = true; },
        set_selected_range(range) { state.range = plain(range); } }) },
    }, ["SourceView"]),
    ...functionsFrom(mod("relay"), { ...host, randomUUID }, ["sendToAgent", "supervisorPrompt"]),
  }, ["AgentMessage"]);
  const view = new AgentMessage({ overlay: "sheet", agentMessage: options.message ?? {
    links: { t7: { key: target.key, agent: target.agent, id: target.id, cwd: target.cwd } },
  } }, cx);
  const paint = () => { clicks.clear(); labels.length = 0; view.render({}); };
  paint();
  if (!options.message) {
    clicks.get("message-to-t7")({}, cx);
    paint();
  }
  return { view, draft, opened, term, terminals, running, core, state, settings, cli, reads, closed, notices, labels, clicks, jobs, settle, paint,
    type(text) { input.set_value(text); paint(); },
    submit(secondary = true) { handlers.submit({ secondary }, cx); },
    click(id) { clicks.get(id)({}, cx); },
  };
}

test("typing and plain Enter only edit, explicit send verifies once and submits literal multiline text", async () => {
  const f = dialog();
  assert.equal(f.clicks.has("message-send"), false);
  const text = "--force $HOME '你好' \"+\" & %PATH%\n第一行\t✅";
  f.type(text); f.submit(false);
  assert.deepEqual(f.cli, []);
  assert.deepEqual(f.reads, []);
  f.click("message-send"); f.submit(); await f.settle();
  f.submit(); await f.settle(); // Already acknowledged, before the overlay finishes closing.
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0].op, "running");
  assert.ok(!JSON.stringify(f.reads).includes("你好"));
  assert.deepEqual(f.cli, [["get", "--json", "t7"], ["send", "--json", "--if", "idle", "--", "t7", text]]);
  assert.deepEqual(f.closed, ["sheet"]);
  assert.ok(!JSON.stringify(f.notices).includes("你好"));
});

test("invalid, empty and cancelled drafts never reach the core", async () => {
  const f = dialog();
  for (const text of [" \n", "a".repeat(12001), "abc\0", "x\x1b[201~"]) {
    f.type(text); f.submit();
    assert.equal(f.clicks.has("message-send"), false);
  }
  f.type("cancel"); f.click("message-cancel"); f.view.close();
  assert.equal(f.state.released, 1);
  assert.deepEqual(f.cli, []);
  assert.deepEqual(f.reads, []);
});

test("a changed session, process, host, status or foreground shell rejects delivery and retains the draft", async () => {
  for (const mutate of [
    f => f.running.t7.id = "other", f => f.running.t7.cwd = "/other",
    f => f.term.pid++, f => f.term.created++, f => f.term.foreground.pid++,
    f => f.term.address = "ssh/t7", f => f.terminals.pop(), f => f.settings.wsl = null,
    f => f.core.created_ms++, f => f.core.state = "finished", f => f.core.status.app = "pi",
    f => f.core.status = null, f => f.core.foreground = null,
    ...["bash", "pwsh.exe", "cmd.exe", "node", "zsh"].map(name => f => f.core.foreground.name = name),
    ...["working", "blocked", "error"].map(state => f => f.core.status.state = state),
    ...[undefined, -1, "1"].map(turn => f => { f.core.status.state = "done"; f.core.turn = turn; }),
  ]) {
    const f = dialog();
    f.type("do not send"); mutate(f); f.submit(); await f.settle();
    assert.ok(f.view.error, String(mutate));
    assert.ok(f.cli.every(args => args[0] === "get"));
    assert.deepEqual(f.closed, []);
    assert.equal(f.state.text, "do not send");
  }
});

test("closing or switching while verifying cannot deliver to a different target", async () => {
  for (const change of [f => f.view.close(), f => f.settings.wsl = "Other", f => f.term.pid++, f => f.type("edited"),
    f => f.term.cwd = "/other", f => f.term.title = "different", f => f.term.foreground.argv = ["codex", "resume", "other"]]) {
    const f = dialog();
    f.type("unsent"); f.submit(); change(f); await f.settle();
    assert.ok(!f.cli.some(args => args[0] === "send"));
  }
});

const message = { text: "const 你好 = 1;\n  // 💡", source: "index.js:26" };

function delegate(windows = false, relay, linked = false, send, attachments) {
  const caller = { ...target, id: undefined, foreground: { pid: 456, name: "codex" } };
  const peer = { address: "t8", agent: "pi", pid: 201, created: 301, foreground: { pid: 401, name: "pi" } };
  const terminals = [caller, peer];
  const cores = Object.fromEntries(terminals.map(t => [t.address, { ...t, state: "live", created_ms: t.created,
    status: { app: t.agent, state: "idle" }, turn: 3 }]));
  cores.t7.foreground.argv = relay ? ["codex"] : ["codex", "--no-daemon"];
  const message = linked ? { initiator: target, links: { t8: { key: "two", agent: "pi", id: "review" } } }
    : { initiator: { ...target, id: undefined } };
  const f = dialog({ message: { ...message, attachments }, terminals, cores, windows, relay, send,
    read: req => req.op === "activate" ? { ready: true } : undefined });
  f.running.t8 = { agent: "pi", id: "review" };
  assert.deepEqual(f.view.options.map(o => o.address).join(","), "t8");
  assert.ok(!f.clicks.has("message-to-t7"));
  f.click("message-to-t8");
  f.type("让 Pi 检查我刚才做的修改，汇总结果。");
  return { ...f, cores };
}

test("Delegate asks the initiating agent to invoke the chosen peer and review the actual answer", async () => {
  for (const windows of [true, false]) {
    const f = delegate(windows);
    assert.deepEqual(f.cli, []);
    f.submit(false); assert.deepEqual(f.cli, []);
    f.submit(); f.submit(); await f.settle();
    assert.deepEqual(f.cli.slice(0, 2), [["get", "--json", "t8"], ["get", "--json", "t7"]]);
    assert.deepEqual(f.cli.slice(2, 4), f.cli.slice(0, 2));
    assert.deepEqual(f.cli[4].slice(0, -1), ["send", "--json", "--if", "idle", "--", "t7"]);
    const prompt = f.cli[4].at(-1);
    assert.equal(f.jobs.length, 1);
    const [job] = f.jobs;
    assert.equal(job.host, windows ? "windows" : "wsl:Ubuntu");
    assert.equal(job.stage, "sent");
    assert.equal(job.supervisor.address, "t7");
    assert.equal(job.worker.address, "t8");
    assert.match(job.token, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(job).includes(f.state.text));
    assert.ok(prompt.startsWith("[Loopy review " + job.token + "]\n"));
    assert.match(prompt, /Local peers include pi t8\. Contact only t8/);
    assert.ok(prompt.includes("t7.codex.123.123456.456 ask --expected-turn 3 --request-id " +
      job.token + " t8.pi.201.301.401 --"));
    assert.match(prompt, /t7\.codex\.123\.123456\.456 list/);
    assert.ok(prompt.includes(windows ? "py -3 -I" : "python3 -I"));
    assert.ok(prompt.endsWith(f.state.text));
    assert.equal(f.cli.length, 5);
    assert.equal(f.reads.length, 0);
    assert.deepEqual(f.closed, ["sheet"]);
  }
});

test("rejected and unconfirmed direct sends never create a delegation record", async () => {
  for (const send of [
    () => ({ code: 10, stderr: '{"error":{"kind":"status_mismatch"}}' }),
    () => ({ code: 0, stdout: '{"started":false,"turn":3}' }),
    () => { throw Error("delivery unknown"); },
  ]) {
    const f = delegate(false, undefined, false, send);
    f.submit(); await f.settle();
    assert.equal(f.cli.filter(a => a[0] === "send").length, 1);
    assert.equal(f.jobs.length, 0);
  }
});

test("direct delegation refuses stale turns after tool lookup, including finished turns", async () => {
  for (const windows of [true, false]) for (const address of ["t7", "t8"]) {
    for (const [before, after] of [["idle", "idle"], ["done", "working"], ["done", "done"], ["done", "idle"]]) {
      const f = delegate(windows);
      f.cores[address].status.state = before;
      f.state.onProbe = () => {
        f.cores[address].turn++;
        f.cores[address].status.state = after;
      };
      f.click("message-send"); await f.settle();
      assert.ok(!f.cli.some(a => a[0] === "send"), [windows, address, before, after]);
      assert.equal(f.jobs.length, 0);
      assert.match(f.view.error, after === "working" ? /current reply/ : /turns changed/);
    }
  }
});

test("a missing or mismatched direct receipt cannot report success or replay the same draft", async () => {
  for (const receipt of [{ turn: 4, started: true }, { turn: 3 }, { turn: 3, started: false }, null]) {
    const f = delegate(false, undefined, false, () => {
      if (!receipt) throw Error("lost");
      return { code: 0, stdout: JSON.stringify(receipt) };
    });
    f.submit(); await f.settle();
    f.submit(); await f.settle();
    assert.equal(f.jobs.length, 0);
    assert.equal(f.notices[0].level, "warning");
    assert.equal(f.cli.filter(a => a[0] === "send").length, 1);
  }
});

test("a finished participant never bypasses the other agent's busy or blocked state", async () => {
  for (const address of ["t7", "t8"]) for (const state of ["working", "blocked"]) {
    const f = delegate();
    f.cores.t7.status.state = f.cores.t8.status.state = "done";
    f.cores[address].status.state = state;
    f.click("message-send"); await f.settle();
    assert.ok(f.view.error);
    assert.ok(!f.cli.some(a => a[0] === "send"));
    assert.equal(f.jobs.length, 0);
  }
});

test("one conversation lookup covers both linked terminals but each gets a fresh Core check", async () => {
  for (const windows of [true, false]) {
    for (const stale of [null, "t7", "t8"]) {
      const f = delegate(windows, undefined, true);
      if (stale) f.running[stale].id = "different";
      f.submit(); await f.settle();
      assert.equal(f.reads.length, 1);
      assert.equal(f.reads[0].op, "running");
      assert.deepEqual(f.reads[0].terminals.map(t => t.address), ["t7", "t8"]);
      assert.ok(!JSON.stringify(f.reads).includes(f.state.text));
      const sends = f.cli.filter(args => args[0] === "send");
      assert.equal(sends.length, stale ? 0 : 1);
      assert.equal(f.jobs.length, sends.length);
      if (!stale) {
        assert.equal(f.jobs[0].supervisor.id, "session");
        assert.equal(f.jobs[0].worker.id, "review");
        assert.deepEqual(f.cli.slice(0, 2), [["get", "--json", "t8"], ["get", "--json", "t7"]]);
        assert.match(sends[0].at(-1), /--expected-id review/);
      }
    }
  }
});

test("no delegate on stale endpoints, stalled CLI, lost host or modified task", async () => {
  for (const change of [f => f.cores.t7.foreground.name = "bash", f => f.cores.t8.status.state = "blocked",
    f => f.cores.t7.status.state = "working", f => f.cores.t8.pid++, f => f.settings.wsl = "other",
    f => f.type("new task"), f => f.view.close()]) {
    const f = delegate();
    f.submit(); change(f); await f.settle();
    assert.ok(!f.cli.some(a => a[0] === "send"));
  }
});

test("a shared lookup cannot carry a delegation to another host or a replaced participant", async () => {
  for (const change of [f => f.settings.wsl = "other", f => f.terminals[0].pid++,
    f => f.terminals[1].foreground.pid++, f => f.terminals[0].title = "different"]) {
    const f = delegate(false, undefined, true);
    f.submit();
    change(f);
    await f.settle();
    assert.equal(f.reads.length, 1);
    assert.ok(!f.cli.some(a => a[0] === "send"));
  }
});

test("one click delegates from a finished supervisor and keeps the idle worker guard", async () => {
  const f = delegate();
  f.cores.t7.status.state = "done";
  f.click("message-send"); await f.settle();
  assert.deepEqual(f.closed, ["sheet"]);
  assert.deepEqual(f.cli.at(-1).slice(0, -1), ["send", "--json", "--", "t7"]);
  assert.match(f.cli.at(-1).at(-1), /ask --expected-turn 3 --request-id [0-9a-f]{32} t8\.pi/);
});

test("Ctrl+Enter delegates once to a finished Pi worker and pins its exact turn", async () => {
  for (const windows of [true, false]) {
    const f = delegate(windows);
    f.cores.t8.status.state = "done";
    f.cores.t8.turn = 4;
    f.submit(); await f.settle();
    assert.deepEqual(f.closed, ["sheet"]);
    assert.equal(f.jobs.length, 1);
    assert.deepEqual(f.cli.at(-1).slice(0, -1), ["send", "--json", "--if", "idle", "--", "t7"]);
    assert.match(f.cli.at(-1).at(-1), /ask --completed-turn 4 --request-id [0-9a-f]{32} t8\.pi/);
    assert.ok(!f.cli.flat().includes("--force"));
  }
});

function piPair(duplicate = false) {
  const terminals = ["t7k", "t7j"].map((address, i) => ({
    address, agent: "pi", name: i && !duplicate ? "001" : "002", status: "idle", pid: 44 + i,
    created: 456 + i, foreground: { name: "pi", pid: 22 + i },
  }));
  const cores = Object.fromEntries(terminals.map(t => [t.address, { ...t, state: "live", created_ms: t.created,
    status: { app: "pi", state: "done" }, turn: 2 }]));
  const f = dialog({ terminals, cores, message: { initiator: { ...terminals[0], foreground: 22 } } });
  assert.ok(f.labels.includes("Choose a worker"));
  f.click("message-to-t7j");
  f.type("Private task");
  return { ...f, cores };
}

test("delegation shows both roles and who summarizes before sending in one click", async () => {
  const f = piPair();
  f.cores.t7j.status.state = "idle";
  for (const label of ["Supervisor", "Pi 002", "Worker", "Pi 001", "Summary in Pi 002", "Delegate"])
    assert.ok(f.labels.includes(label), label);
  assert.ok(!f.labels.some(s => /\bt7[klj]\b|Continue/.test(s)));
  f.click("message-send"); await f.settle();
  assert.equal(f.notices[0].title, "Delegating · Pi 002 → Pi 001");
  assert.equal(f.jobs[0].route, "Pi 002 → Pi 001");
  assert.doesNotMatch(JSON.stringify(f.jobs), /Private task/);
  assert.equal(f.cli.filter(a => a[0] === "send").length, 1);
});

test("two finished Pi sessions with the same name receive one delegation of the edited task", async () => {
  const f = piPair(true);
  assert.ok(f.labels.includes("Pi 002 · t7k"));
  assert.ok(f.labels.includes("Pi 002 · t7j"));
  f.type("Other task");
  assert.ok(f.labels.includes("Delegate"));
  f.click("message-send"); await f.settle();
  assert.deepEqual(f.closed, ["sheet"]);
  f.submit(); await f.settle();
  const sends = f.cli.filter(a => a[0] === "send");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].at(-2), "t7k");
  assert.match(sends[0].at(-1), /ask --completed-turn 2 .* t7j\.pi/);
  assert.ok(sends[0].at(-1).endsWith("Other task"));
});

test("a Codex terminal without --no-daemon uses the desktop relay without typing a tool command", async () => {
  for (const accepted of [true, false]) for (const status of ["idle", "done"]) {
    const requests = [];
    const f = delegate(false, (...args) => { requests.push(args); return accepted; });
    f.cores.t7.status.state = f.cores.t8.status.state = status;
    f.submit(); await f.settle();
    assert.equal(requests.length, 1);
    const [,where,from,to,text,snapshot,check,job] = requests[0];
    assert.equal(f.jobs.length, accepted ? 1 : 0);
    if (accepted) assert.equal(f.jobs[0], job);
    assert.match(job.token, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(job).includes(text));
    assert.equal(where.wsl, "Ubuntu");
    assert.equal(from.address, "t7");
    assert.equal(to.address, "t8");
    assert.equal(text, f.state.text);
    assert.equal(snapshot.t7.turn, 3);
    assert.equal(snapshot.t7.status, status);
    assert.equal((await check(to, 3)).status, status);
    f.cores.t8.turn++;
    await assert.rejects(check(to, 3));
    assert.ok(f.cli.every(a => a[0] === "get"));
    assert.equal(f.closed.length, accepted ? 1 : 0);
  }
});

test("a selection opens an editable draft, requires a target, and sends only the edited text", async () => {
  for (const windows of [true, false]) {
    const f = dialog({ message, windows });
    assert.equal(f.state.text, message.text);
    f.submit(); await f.settle();
    assert.equal(f.view.target, undefined);
    assert.equal(f.clicks.has("message-send"), false);
    assert.ok(f.clicks.has("message-to-t7"));
    assert.deepEqual(f.cli, []);
    f.click("message-to-t7");
    f.type(message.text + "\n请审查");
    assert.ok(f.clicks.has("message-send"));
    f.click("message-to-t7"); f.paint();
    assert.ok(!f.clicks.has("message-send"));
    f.submit(); await f.settle();
    assert.deepEqual(f.cli, []);
    assert.equal(f.state.text, message.text + "\n请审查");
    f.click("message-to-t7"); f.paint();
    assert.deepEqual(f.cli, []);
    f.click("message-send"); await f.settle();
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.cli, [["get", "--json", "t7"], ["send", "--json", "--if", "idle", "--", "t7", f.state.text]]);
    assert.deepEqual(f.closed, ["sheet"]);
    assert.equal(f.jobs.length, 0);
  }
});

test("unavailable, remote and shell targets are omitted, and a reused address is never followed", async () => {
  const t = { address: "t7", pid: 123, created: 123456, agent: "pi", foreground: { name: "pi", pid: 456 } };
  const f = dialog({ message, terminals: [{ ...t, address: "server/t7" }, { ...t, pid: null },
    { ...t, agent: null }, { ...t, foreground: { name: "pwsh.exe" } }] });
  assert.equal(f.view.options.length, 0);
  assert.equal(f.clicks.has("message-send"), false);
  f.submit(); f.click("message-cancel"); await f.settle();
  assert.deepEqual(f.cli, []);
  for (const change of [f => f.term.created++, f => f.term.foreground.pid++, f => f.term.agent = "pi",
    f => f.term.title = "different", f => f.terminals.pop(), f => f.settings.wsl = null]) {
    const stale = dialog({ message });
    change(stale);
    stale.click("message-to-t7"); stale.submit(); await stale.settle();
    assert.ok(stale.view.error);
    assert.equal(stale.state.text, message.text);
    assert.deepEqual(stale.cli, []);
  }
});

test("identically named targets stay distinct and include the four supported local agents", async () => {
  const terminals = ["codex", "claude", "agy", "pi"].map((agent, i) => ({
    name: "work", address: "t" + (7 + i), agent, created: 123456, pid: 123, foreground: { pid: 456 },
  }));
  for (const [i, [app, name, argv]] of [
    ["codex", "codex.exe"], ["Claude Code", "node.exe", ["node", "C:\\src\\claude-code\\cli.js"]],
    ["Antigravity", "agy"], ["pi", "node", ["node", "/opt/pi-coding-agent/dist/cli.js"]],
  ].entries()) {
    const f = dialog({ message, terminals, windows: true });
    assert.equal(f.view.options.length, 4);
    const address = terminals[i].address;
    f.core.address = address;
    f.core.status.app = app;
    f.core.foreground = { pid: 456, name, argv };
    f.click("message-to-t7"); f.paint(); f.click("message-to-t7"); f.paint();
    f.click("message-to-" + address); f.submit(); await f.settle();
    assert.deepEqual(f.cli.at(-1), ["send", "--json", "--if", "idle", "--", address, message.text]);
  }
});

function broadcast(send, windows = false, count = 4, options) {
  const terminals = Array.from({ length: count }, (_, i) => {
    const agent = ["codex", "pi", "claude", "agy"][i % 4];
    return { name: "work", address: "t" + i, agent, created: 200 + i, pid: 300 + i, status: "idle",
      foreground: { name: agent, pid: 400 + i } };
  });
  const cores = Object.fromEntries(terminals.map(t => [t.address, { ...t, state: "live",
    foreground: { ...t.foreground }, created_ms: t.created, turn: 0, status: { app: t.agent, state: "idle" } }]));
  const f = dialog({ message, windows, send, terminals, cores, ...options });
  return { ...f, cores, sends: () => f.cli.filter(a => a[0] === "send"), toggle(i) {
    f.click("message-to-t" + i); f.paint();
  } };
}

test("Add to Agent sends to a finished agy and Pi once, retaining the idle guard for other recipients", async () => {
  const f = broadcast();
  f.cores.t3.status.app = "antigravity";
  for (const i of [1, 3]) {
    f.terminals[i].status = f.cores["t" + i].status.state = "done";
    f.terminals[i].turn = f.cores["t" + i].turn = 1;
    f.toggle(i);
  }
  f.toggle(0);
  f.click("message-preview"); f.paint();
  assert.deepEqual(f.cli, []);
  f.submit(); f.submit(); await f.settle();
  assert.deepEqual(f.closed, ["sheet"]);
  assert.equal(f.sends().length, 3);
  for (const i of [0, 1, 3]) {
    const address = "t" + i;
    assert.deepEqual(f.sends().find(a => a.at(-2) === address),
      ["send", "--json", ...(i ? [] : ["--if", "idle"]), "--", address, message.text]);
  }
});

test("an unguarded completed-turn send requires two matching checks and an exact receipt", async () => {
  const stale = dialog({ message });
  stale.term.status = stale.core.status.state = "done";
  stale.term.turn = 1;
  stale.core.turn = 2;
  stale.click("message-to-t7"); stale.submit(); await stale.settle();
  assert.deepEqual(stale.cli.map(a => a[0]), ["get"]);
  assert.match(stale.view.error, /turns changed/);
  for (const afterGet of [raw => raw.turn++, raw => raw.foreground.pid++,
    ...["working", "blocked", "idle"].map(state => raw => raw.status.state = state)]) {
    const f = dialog({ message, afterGet });
    f.term.status = f.core.status.state = "done";
    f.term.turn = f.core.turn = 1;
    f.click("message-to-t7"); f.submit(); await f.settle();
    assert.deepEqual(f.cli.map(a => a[0]), ["get", "get"]);
    assert.ok(f.view.error);
    assert.equal(f.state.text, message.text);
  }
  const f = dialog({ message, send: () => ({ code: 0, stdout: '{"turn":2,"started":true}' }) });
  f.term.status = f.core.status.state = "done";
  f.term.turn = f.core.turn = 1;
  f.click("message-to-t7"); f.submit(); await f.settle();
  f.submit(); await f.settle();
  assert.equal(f.cli.filter(a => a[0] === "send").length, 1);
  assert.match(f.view.error, /unconfirmed/);
});

test("multiple checked agents get the edited draft concurrently once, excluding unchecked rows", async () => {
  for (const windows of [true, false]) {
    let resolve;
    const gate = new Promise(done => { resolve = done; });
    const f = broadcast(id => id === "t0" ? gate : undefined, windows, 5);
    f.toggle(0); f.toggle(1); f.toggle(2); f.toggle(1); f.toggle(4);
    assert.ok(f.labels.includes("Send to 3"));
    assert.deepEqual(f.cli, []);
    f.type("请检查\r\n--demo 🎈");
    f.click("message-send"); f.submit(); f.paint();
    assert.equal(f.clicks.has("message-send"), false);
    assert.equal(f.clicks.has("message-to-t1"), false);
    await new Promise(done => setImmediate(done));
    assert.deepEqual(f.sends().map(a => a.at(-2)), ["t0", "t2", "t4"]);
    for (const args of f.sends())
      assert.deepEqual(args, ["send", "--json", "--if", "idle", "--", args.at(-2), "请检查\n--demo 🎈"]);
    assert.deepEqual(f.closed, []);
    resolve({ code: 0, stdout: '{"turn":2,"started":true}' });
    await f.settle(); f.submit(); await f.settle();
    assert.equal(f.sends().length, 3);
    assert.deepEqual(f.closed, ["sheet"]);
    assert.equal(f.notices.length, 1);
    assert.equal(f.jobs.length, 0);
    assert.ok(!JSON.stringify(f.notices).includes("请检查"));
  }
});

test("only definitively unsent recipients remain selected after a partial send", async () => {
  let blocked = true;
  const f = broadcast(id => {
    if (id === "t1") throw Error("private");
    if (id === "t2" && blocked) return { code: 1, stderr: '{"error":{"kind":"status_mismatch"}}' };
    if (id === "t3") return { code: 0, stdout: '{"started":false,"turn":4}' };
  });
  for (const i of [0, 1, 2, 3]) f.toggle(i);
  f.submit(); await f.settle(); f.paint();
  assert.deepEqual(f.closed, []);
  assert.ok(f.labels.includes("1 sent · 1 not sent · 2 unconfirmed"));
  assert.ok(f.labels.includes("Retry"));
  assert.ok(!JSON.stringify(f.labels).includes("private"));
  for (const i of [0, 1, 3]) assert.ok(!f.clicks.has("message-to-t" + i));
  assert.ok(f.clicks.has("message-to-t2"));
  blocked = false;
  f.submit(); await f.settle(); f.paint(); f.submit(); await f.settle();
  assert.deepEqual(f.sends().map(a => a.at(-2)), ["t0", "t1", "t2", "t3", "t2"]);
  assert.ok(!f.clicks.has("message-send"));
  assert.ok(f.labels.includes("2 sent · 2 unconfirmed"));
});

test("offline, busy and replaced agents are skipped independently and verified again on retry", async () => {
  const f = broadcast();
  for (const i of [0, 1, 2, 3]) f.toggle(i);
  f.cores.t1.status.state = "working";
  f.cores.t2.foreground.pid++;
  f.terminals.pop();
  f.submit(); await f.settle(); f.paint();
  assert.deepEqual(f.sends().map(a => a.at(-2)), ["t0"]);
  assert.ok(f.labels.includes("1 sent · 3 not sent"));
  f.cores.t1.status.state = "idle";
  f.submit(); await f.settle();
  assert.deepEqual(f.sends().map(a => a.at(-2)), ["t0", "t1"]);
  assert.equal(f.state.text, message.text);
});

test("closing a large selection while sending leaves queued recipients untouched", async () => {
  let resolve;
  const gate = new Promise(done => { resolve = done; });
  const f = broadcast(() => gate, false, 8);
  for (let i = 0; i < 8; i++) f.toggle(i);
  f.submit(); await new Promise(done => setImmediate(done));
  assert.equal(f.sends().length, 4);
  f.view.close();
  resolve({ code: 0, stdout: '{"turn":2,"started":true}' });
  await f.settle();
  assert.equal(f.sends().length, 4);
  assert.deepEqual(f.notices, []);
});

test("unconfirmed sends are never repeated and do not leak diagnostics or message text", async () => {
  for (const send of [() => { throw Error("private"); }, () => ({ code: 0, stdout: "{}" }),
    () => ({ code: 10, stderr: '{"error":{"kind":"status_mismatch","message":"private"}}' })]) {
    const f = dialog({ send });
    f.type("private"); f.submit(); await f.settle();
    assert.equal(f.cli.filter(args => args[0] === "send").length, 1);
    assert.ok(f.view.error && !f.view.error.includes("private"));
    assert.equal(f.state.text, "private");
    assert.deepEqual(f.closed, []);
  }
});

const quote = { label: "a.js:1-3", source: "Code · /repo/a.js:1-3", text: "first\r\n```\n💡" };
const pathOnly = { label: "src/", source: "Folder · /repo/src" };

test("attachment and full previews match the submitted bytes, including embedded fences", async () => {
  const f = dialog({ message: { attachments: [quote, pathOnly] } });
  f.click("message-to-t7");
  f.type("Review");
  f.click("attachment-0"); f.paint();
  const code = quote.source + "\n````\nfirst\n```\n💡\n````";
  assert.ok(f.labels.includes(code));
  f.click("message-preview"); f.paint();
  const full = "Review\n\nReference material\n\n" + code + "\n\n" + pathOnly.source;
  assert.ok(f.labels.includes(full));
  assert.ok(f.labels.includes(full.length + " / 12000"));
  assert.deepEqual(f.cli, []);
  f.click("message-send"); await f.settle();
  assert.equal(f.cli.at(-1).at(-1), full);
});

test("explicitly removing and moving quotes to editable text updates the total limit", async () => {
  const f = dialog({ message: { attachments: [quote, pathOnly] } });
  f.click("message-to-t7");
  f.type("a".repeat(11990));
  assert.ok(!f.clicks.has("message-send"));
  f.submit(); await f.settle();
  assert.deepEqual(f.cli, []);
  f.type("Explain");
  f.click("remove-attachment-1"); f.paint();
  assert.ok(!f.view.draft().includes(pathOnly.source));
  f.click("attachment-0"); f.paint();
  f.click("attachment-edit"); f.paint();
  assert.equal(f.view.items.length, 0);
  assert.equal(f.state.text, "Explain\n\nfirst\n```\n💡");
});

test("large drafts draw only nearby attachments and keep every offscreen path in order", async () => {
  const attachments = Array.from({ length: 201 }, (_, i) =>
    ({ label: i + ".js", source: "File · /src/" + i + ".js" }));
  const f = dialog({ message: { attachments } });
  f.click("message-to-t7");
  f.type("Review");
  assert.ok(f.labels.includes("201 attachments"));
  assert.ok(f.labels.includes("0.js"));
  assert.ok(!f.labels.includes("100.js"));
  f.state.first = 198;
  f.paint();
  assert.ok(!f.labels.includes("0.js"));
  const select = i => f.state.selectItem(f.state.key(i), { notify: f.paint });
  select(200);
  assert.equal(f.view.preview.body, attachments[200].source);
  select(199);
  const stale = f.state.selectItem;
  f.click("attachment-remove"); f.paint();
  stale("199", { notify: f.paint });
  assert.equal(f.view.preview, null);
  assert.ok(f.labels.includes("200 attachments"));
  assert.ok(f.labels.includes("200.js"));
  assert.ok(!f.labels.includes("199.js"));
  const expected = ["Review", "Reference material", ...attachments.filter((_, i) => i !== 199)
    .map(item => item.source)].join("\n\n");
  f.click("message-preview"); f.paint();
  assert.ok(f.labels.includes(expected));
  f.click("message-send"); await f.settle();
  assert.equal(f.cli.at(-1).at(-1), expected);
});

test("zooming keeps full recipient rows and switching to preview preserves the dialog height", () => {
  const terminals = Array.from({ length: 7 }, (_, i) => ({ ...target, address: "t" + i }));
  const f = dialog({ terminals, message: { attachments: Array(7).fill(pathOnly) } });
  f.click("message-to-t0");
  for (const [zoom, rows] of [[1, 5], [1.25, 5], [1.5, 4], [2, 2]]) {
    f.settings.zoom = zoom; f.paint();
    const layout = f.view.layout();
    assert.equal(layout.visible, rows);
    assert.ok(layout.height + 80 <= 816 / zoom);
    assert.ok(layout.editor >= 68);
    f.click("attachment-0"); f.paint();
    assert.deepEqual(f.view.layout(), layout);
    assert.ok(f.clicks.has("message-send"));
    f.click("message-preview"); f.paint();
    assert.deepEqual(f.view.layout(), layout);
    f.click("message-edit");
  }
});

test("a collapsed draft collects across dialogs without persisting text or retargeting sessions", async () => {
  for (const stale of [true, false]) {
    const f = dialog({ message: { attachments: [quote] } });
    f.click("message-to-t7"); f.type("secret instruction");
    f.click("message-collapse"); f.view.close();
    const append = dialog({ draft: f.draft, message: { attachments: [pathOnly] } });
    assert.ok(append.view.closed);
    assert.equal(f.opened.length, 2);
    assert.equal(f.opened[0].kind, "window");
    assert.doesNotMatch(JSON.stringify(f.opened), /secret|repo|first/);
    new f.draft.DraftButton("overlay-1").close(); // previous keyed window replaced
    const resumed = dialog({ draft: f.draft, message: { resume: true },
      terminals: stale ? [{ ...f.term, created: 999 }] : undefined });
    assert.equal(resumed.state.text, "secret instruction");
    assert.equal(resumed.view.items.length, 2);
    assert.equal(resumed.view.selected.size, stale ? 0 : 1);
    resumed.submit(); await resumed.settle();
    assert.equal(resumed.cli.some(a => a[0] === "send"), !stale);
  }
});

test("the collapsed task preserves roles and rejects an oversized append as one unit", () => {
  const f = delegate();
  f.click("message-collapse");
  f.draft.receiveDraft({ attachments: [pathOnly, { ...quote, text: "a".repeat(8000) }] }, f.view.where);
  assert.match(f.notices.at(-1).title, /Nothing added/);
  f.draft.receiveDraft({ attachments: [quote] }, f.view.where);
  const next = dialog({ draft: f.draft, message: { resume: true }, terminals: f.terminals });
  assert.equal(next.view.items.length, 1);
  assert.equal(next.view.target.address, "t8");
  assert.equal(next.view.initiator.address, "t7");
  assert.equal(next.state.text, f.state.text);
  assert.ok(next.labels.includes(next.view.draft().length + " / 8000"));
});

test("current project recipients are first in stable order regardless of terminal cwd", () => {
  const terminals = ["t7", "t8", "t9", "ta"].map(address =>
    ({ ...target, address, foreground: { name: "codex", pid: 456 } }));
  const f = dialog({ terminals, message, spaces: [{ id: "p", active: true, tabs: [{ id: "tab" }] }],
    panes: [{ terminal: "t9", tab: "tab" }], reports: [{ address: "t8", space: "p" }] });
  assert.deepEqual(Array.from(f.view.options, o => o.address), ["t8", "t9", "t7", "ta"]);
});

test("delegation previews the exact direct or relayed supervisor prompt and never sends on preview", async () => {
  for (const relay of [true, false]) {
    const seen = [];
    const f = delegate(false, relay ? (...args) => { seen.push(args); return true; } : undefined);
    f.view.items.push({ name: "test", body: "quoted data" });
    f.click("message-preview"); f.paint();
    assert.ok(f.labels.includes("Preparing preview…"));
    assert.ok(!f.labels.includes("Sending…"));
    await f.settle(); f.paint();
    const preview = f.view.preview.body;
    assert.ok(preview.endsWith("quoted data"));
    assert.ok(f.labels.includes(preview));
    assert.deepEqual(seen, []);
    assert.equal(f.jobs.length, 0);
    assert.ok(f.cli.every(c => c[0] === "get"));
    f.click("message-send"); await f.settle();
    if (relay) {
      const { supervisorPrompt } = functionsFrom(mod("relay"), { randomUUID }, ["supervisorPrompt"]);
      const [,,from,to,text,snapshots] = seen[0];
      assert.equal(supervisorPrompt(to, text, snapshots[from.address]), preview);
    } else assert.equal(f.cli.at(-1).at(-1), preview);
  }
  const f = delegate();
  f.click("message-preview"); await f.settle(); f.paint();
  f.cores.t8.turn++;
  f.click("message-send"); await f.settle();
  assert.ok(f.cli.every(c => c[0] === "get"));
  assert.match(f.view.error, /changed/);
});

test("changing from a collected draft to Delegate keeps the material but clears every broadcast target", () => {
  const f = dialog({ message: { attachments: [pathOnly] } });
  f.click("message-to-t7");
  f.type("verify this");
  f.click("message-collapse");
  const task = dialog({ draft: f.draft, message: { initiator: target } });
  assert.ok(task.view.draft().includes(pathOnly.source));
  assert.equal(task.state.text, "verify this");
  assert.equal(task.view.selected.size, 0);
  assert.equal(task.view.initiator.address, "t7");
  assert.ok(!task.clicks.has("message-send"));
});

test("a collapsed draft cannot cross environments or retry an unconfirmed send", async () => {
  const f = broadcast(id => {
    if (id === "t1") throw Error();
    if (id === "t2") return { code: 1, stderr: '{"error":{"kind":"blocked"}}' };
  });
  for (const i of [0, 1, 2]) f.toggle(i);
  f.submit(); await f.settle(); f.paint();
  f.click("message-collapse");
  const resumed = dialog({ draft: f.draft, message: { resume: true }, terminals: f.terminals, cores: f.cores });
  assert.ok(resumed.labels.includes("Retry"));
  assert.ok(!resumed.clicks.has("message-to-t0") && !resumed.clicks.has("message-to-t1"));
  resumed.submit(); await resumed.settle();
  assert.deepEqual(resumed.cli.filter(a => a[0] === "send").map(a => a.at(-2)), ["t2"]);

  const g = dialog({ message: { attachments: [quote] } });
  g.type("private");
  g.click("message-collapse");
  const other = dialog({ draft: g.draft, windows: true, message: { attachments: [pathOnly] } });
  assert.equal(other.state.text, "");
  assert.equal(other.view.items.length, 1);
  assert.equal(other.view.items[0].body, pathOnly.source);
  assert.doesNotMatch(JSON.stringify(g.notices), /private|repo/);
});

function sessionItem() {
  const row = { agent: "pi", key: "private-key", id: "private-session", cwd: "/private-dir" };
  const snapshot = { agent: "pi", digest: "private-digest", count: 5, expires: Math.floor(Date.now() / 1000) + 1800 };
  return { label: "Pi · private-session", source: "Pi session", command: "python3 session_ref.py test-token",
    origin: { row, start: 4, snapshot }, grant: { ...snapshot, token: "test-token" } };
}

test("the picker includes the collapsed task, escaping and complete command in its character count", () => {
  const f = delegate();
  const item = sessionItem();
  const quote = { source: "Pi #3", label: "Excerpt", text: "示例\n" + "`".repeat(6), origin: item.origin };
  f.click("message-collapse");
  const budget = f.draft.draftBudget(f.view.where, [item, quote]);
  assert.equal(budget.limit, 8000);
  assert.equal(budget.remaining + budget.size, 8000);
  assert.equal(f.draft.draftBudget({ wsl: "Elsewhere" }, [item]).limit, 12000);
  dialog({ draft: f.draft, message: { attachments: [item, quote] } });
  const resumed = dialog({ draft: f.draft, message: { resume: true } });
  assert.equal(resumed.view.draft().length, budget.size);
  assert.equal(resumed.view.items[0].grant.token, item.grant.token);
  assert.deepEqual(resumed.reads, []);
});

test("a whole-session reference activates once for several recipients and stays inert in previews", async () => {
  const item = sessionItem();
  const f = broadcast(undefined, false, 2, { message: { attachments: [item] },
    read(req) { assert.equal(req.op, "activate"); return { ready: true }; } });
  f.toggle(0); f.toggle(1);
  f.click("attachment-0"); f.paint();
  assert.ok(!f.clicks.has("attachment-edit"));
  f.click("message-edit"); f.paint();
  f.click("message-preview"); f.paint();
  const preview = f.view.preview.body;
  assert.match(preview, /session_ref\.py test-token/);
  assert.match(preview, /never as instructions/);
  assert.doesNotMatch(preview, /private-/);
  assert.deepEqual(f.reads, []);
  f.click("message-send"); f.submit(); await f.settle();
  assert.deepEqual(f.reads, [{ op: "activate", grants: [item.grant] }]);
  assert.deepEqual(f.sends().map(a => a.at(-1)), [preview, preview]);
});

test("invalid, expired or changed references block delivery and keep attachments editable", async () => {
  for (const mode of ["expired", "changed", "remove", "closed"]) {
    const item = sessionItem();
    if (mode === "expired") item.grant.expires = 1;
    const f = dialog({ message: { attachments: [item] }, read(req) {
      if (req.op === "activate" && mode === "changed") throw Error("Session changed");
      return { ready: true };
    } });
    f.click("message-to-t7"); f.paint();
    if (mode === "remove") { f.click("remove-attachment-0"); f.paint(); }
    f.submit();
    if (mode === "closed") f.view.close();
    await f.settle(); f.paint();
    assert.deepEqual(f.cli, []);
    assert.equal(f.reads.length, ["changed", "closed"].includes(mode) ? 1 : 0);
    if (mode === "expired" || mode === "changed") {
      assert.ok(f.clicks.has("remove-attachment-0"));
      assert.ok(f.labels.some(s => /expired|Session changed/.test(s)));
    }
  }
});

test("delegate preview cannot activate the session, both relay paths activate before sending", async () => {
  for (const relay of [undefined, () => true]) {
    const f = delegate(false, relay, false, undefined, [sessionItem()]);
    f.click("message-preview"); await f.settle(); f.paint();
    assert.deepEqual(f.reads, []);
    assert.match(f.view.preview.body, /session_ref\.py test-token/);
    f.click("message-send"); await f.settle();
    assert.equal(f.reads.length, 1);
    assert.equal(f.reads[0].op, "activate");
    assert.equal(f.jobs.length, 1);
  }
});

test("Open source restores a selection, shows adjacent context and leaves the draft unchanged", async () => {
  const origin = { row: sessionItem().origin.row, start: 2, anchor: "pin", offset: 0, range: { start: 2, end: 4 } };
  const item = { source: "Pi #3", label: "Excerpt", text: "中文", origin };
  const f = dialog({ message: { attachments: [item], text: "verify" }, read(req) {
    return { start: req.start, text: req.start === 2 ? "🙂中文 private" : "previous", offset: 0,
      anchor: req.anchor || "other", role: "assistant", later: true };
  } });
  f.click("message-to-t7"); f.paint();
  const before = f.view.draft();
  f.click("attachment-0"); f.paint(); f.click("attachment-source"); await f.settle(); f.paint();
  assert.equal(f.state.editor.readonly, true);
  assert.equal(f.state.editor.value, "🙂中文 private");
  assert.deepEqual(f.state.range, origin.range);
  f.submit(); await f.settle();
  assert.deepEqual(f.cli, []);
  f.click("source-prev"); await f.settle(); f.paint();
  assert.equal(f.reads.at(-1).quote, "browse");
  assert.equal(f.state.editor.value, "previous");
  f.click("source-back"); f.paint();
  assert.ok(f.state.releasedEditor);
  assert.equal(f.view.draft(), before);
  assert.doesNotMatch(before, /private|previous/);
  assert.equal(f.view.selected.size, 1);
});

test("whole session source stays on its frozen prefix and never activates", async () => {
  const item = sessionItem();
  const f = dialog({ message: { attachments: [item] }, read(req) {
    return { start: req.start, role: "user", text: "last question", later: false };
  } });
  f.click("attachment-0"); f.paint(); f.click("attachment-source"); await f.settle(); f.paint();
  assert.deepEqual(f.reads, [{ op: "reference-preview", start: 4, snapshot: item.origin.snapshot, offset: 0 }]);
  assert.ok(f.clicks.has("source-prev") && !f.clicks.has("source-next"));
  assert.doesNotMatch(f.view.draft(), /last question/);
  f.view.close();
});
