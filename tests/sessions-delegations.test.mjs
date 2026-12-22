import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { events, functionsFrom } from "./mod-view.mjs";

const file = new URL("../mods/loopy-sessions/delegations.js", import.meta.url);
const worker = { found: true, text: "执行者原文" };
const supervisor = { found: true, text: "监督者汇总" };

function fixture() {
  const { cx, settle } = events();
  const timers = new Set(), requests = [], clicks = new Map(), labels = [], dialogs = [];
  cx.timer.after = (delay, fn) => {
    const task = { fn, cancel: () => timers.delete(task) };
    timers.add(task);
    return task;
  };
  cx.sleep = async delay => { host.delays.push(delay); host.onSleep?.(); };
  function element() {
    let id;
    const el = new Proxy({}, { get: (_, method) => (...args) => {
      if (method === "id") id = args[0];
      if (method === "on_click") clicks.set(id, args[0]);
      if (method === "child" && typeof args[0] === "string") labels.push(args[0]);
      if (method === "when" && args[0]) args[1](el);
      return el;
    } });
    return el;
  }
  const host = { visible: true, where: { wsl: "Ubuntu" }, delays: [], reply: () => ({ worker, supervisor }) };
  const terminals = [1, 2].map(pid => ({ pid, agent: "pi", address: "t" + pid, created: 100 + pid,
    id: "session" + pid, foreground: { pid }, status: "idle", argv: ["private"] }));
  const api = functionsFrom(file, {
    randomUUID, window: () => host, location: () => host.hidden ? null : host.where,
    environment: () => host.where, localTerminals: () => terminals,
    openOverlay: spec => dialogs.push(spec), closeOverlay: id => { host.closed = id; },
    read: async (_, req) => {
      requests.push(req);
      const result = await host.reply();
      const status = side => ({ found: side.found, answered: !!side.text });
      return req.statusOnly ? { worker: status(result.worker), supervisor: status(result.supervisor) } : result;
    },
    div: element, h_flex: element, v_flex: element, svg: element,
  }, ["Delegations", "delegation", "remember"]);
  const panel = new api.Delegations();
  const add = (where = host.where) => {
    const sides = terminals.map(t => ({ ...t, foreground: t.foreground.pid }));
    const job = api.delegation(where, ...sides, ["Pi 002", "Pi 001"]);
    api.remember(job);
    return job;
  };
  const paint = (view = panel) => {
    labels.length = 0;
    clicks.clear();
    if (view.overlay) view.dialog({}, cx);
    else view.card({}, cx, host.where, terminals);
    return labels.join(" | ");
  };
  const click = id => clicks.get("delegate-" + id)({}, cx);
  const open = () => {
    click("view");
    return new api.Delegations({ overlay: "results", ...dialogs.at(-1).props });
  };
  const run = async () => {
    for (const timer of [...timers]) { timer.cancel(); timer.fn(cx); }
    await settle();
  };
  return { panel, host, terminals, requests, timers, dialogs, add, paint, click, open, run };
}

test("native activity drives progress without running a reader for each paint", async () => {
  const f = fixture();
  assert.equal(f.paint(), "");
  const job = f.add(), [lead, peer] = f.terminals;
  lead.status = "working";
  assert.match(f.paint(), /Preparing task/);
  peer.status = "blocked";
  assert.match(f.paint(), /Worker needs you/);
  peer.status = "working";
  for (let i = 0; i < 20; i++) assert.match(f.paint(), /Worker running/);
  peer.status = "done";
  assert.match(f.paint(), /Reviewing reply/);
  assert.equal(f.timers.size, 0);
  lead.status = "done";
  assert.match(f.paint(), /Checking replies/);
  f.paint();
  assert.equal(f.timers.size, 1);
  await f.run();
  assert.match(f.paint(), /Replies ready.*Compare/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].token, job.token);
  assert.equal(f.requests[0].statusOnly, true);
  assert.equal(f.requests[0].worker.id, peer.id);
  assert.doesNotMatch(JSON.stringify(job), /private|执行者|监督者/);
  peer.status = "working";
  assert.match(f.paint(), /Replies ready/);
  assert.equal(f.timers.size, 0);
});

test("a late summary updates the card automatically and the comparison owns its own retries", async () => {
  for (const open of [false, true]) {
    const f = fixture(), job = f.add();
    let elapsed = 0;
    f.host.reply = () => ({ worker, supervisor: elapsed >= 3300 ? supervisor : { found: true } });
    f.host.onSleep = () => { elapsed += f.host.delays.at(-1); };
    f.paint();
    const view = open ? f.open() : f.panel;
    f.paint(view);
    await f.run();
    assert.deepEqual(f.host.delays, [1200, 2400]);
    assert.equal(f.requests.length, 3);
    assert.ok(f.requests.every(req => req.statusOnly === !open));
    assert.ok(job.ready);
    if (open) assert.match(f.paint(view), /执行者原文.*监督者汇总/);
    assert.match(f.paint(), /Replies ready.*Compare/);
    assert.equal(f.timers.size, 0);
  }
});

test("backoff stops when hidden, dismissed, switched to another environment or busy again", async () => {
  for (const stop of [
    f => { f.host.hidden = true; },
    f => { f.host.visible = false; },
    f => { f.click("dismiss"); },
    f => { f.host.where = { windows: true }; },
    (_, job) => { job.stage = "unconfirmed"; },
    f => { f.terminals[0].status = "working"; f.paint(); },
  ]) {
    const f = fixture(), job = f.add();
    f.host.reply = () => ({ worker, supervisor: { found: true } });
    f.host.onSleep = () => stop(f, job);
    f.paint(); await f.run();
    assert.ok(!job.ready);
    assert.equal(f.requests.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test("closing a pending comparison hands the next check back to Recent", async () => {
  const f = fixture(), job = f.add();
  f.host.reply = () => ({ worker, supervisor: { found: true } });
  f.paint();
  const overlay = f.open();
  f.paint(overlay);
  f.host.onSleep = () => overlay.clear();
  await f.run();
  assert.ok(!job.ready && !job.viewer);
  assert.equal(f.requests.length, 1);
  f.host.reply = () => ({ worker, supervisor });
  f.paint(); await f.run();
  assert.deepEqual(f.requests.map(r => r.statusOnly), [false, true]);
  assert.match(f.paint(), /Replies ready.*Compare/);
});

test("only the comparison reads the reply bodies into view state and refresh never sends", async () => {
  const f = fixture(), job = f.add();
  f.host.reply = () => ({ worker, supervisor: { found: true } });
  f.paint(); await f.run();
  assert.match(f.paint(), /Worker replied.*View/);
  assert.ok(!f.panel.replies);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.host.delays, [1200, 2400, 4800]);
  for (let i = 0; i < 50; i++) f.paint();
  assert.equal(f.timers.size, 0);
  const overlay = f.open();
  assert.deepEqual({ ...f.dialogs[0].props }, { delegation: job.token });
  f.paint(overlay); await f.run();
  assert.equal(f.requests.at(-1).statusOnly, false);
  assert.match(f.paint(overlay), /Worker.*Pi 001.*执行者原文.*Supervisor.*Pi 002.*Waiting/);
  assert.ok(!job.ready);
  f.host.reply = () => ({ worker: { ...worker, truncated: true }, supervisor });
  f.click("refresh");
  f.paint(overlay); await f.run();
  assert.match(f.paint(overlay), /执行者原文.*24,000.*监督者汇总/);
  assert.ok(f.requests.every(r => r.op === "delegation-replies"));
  f.click("close");
  assert.equal(f.host.closed, "results");
  overlay.clear();
  assert.ok(!job.viewer);
  assert.match(f.paint(), /Compare/);
});

test("cancelled, hidden and cross-environment reads cannot populate a later comparison", async () => {
  const f = fixture(), job = f.add();
  f.paint(); f.host.hidden = true;
  await f.run();
  f.host.hidden = false;
  f.paint(); f.host.visible = false;
  await f.run();
  assert.equal(f.requests.length, 0);
  f.host.visible = true;
  f.paint();
  const overlay = f.open();
  f.panel.clear();
  let resolve;
  f.host.reply = () => new Promise(done => { resolve = done; });
  f.paint(overlay);
  const pending = f.run();
  f.host.where = { windows: true };
  resolve({ worker, supervisor });
  await pending;
  assert.ok(!job.ready && !overlay.replies);
  assert.match(f.paint(overlay), /no longer available/);
  assert.equal(f.paint(), "");
  assert.equal(f.requests.length, 1);
});

test("multiple delegations stay bounded, switch by identity and dismissal cancels only the lookup", async () => {
  const f = fixture();
  const jobs = Array.from({ length: 10 }, () => f.add());
  assert.match(f.paint(), /8\/8/);
  f.click("left");
  assert.match(f.paint(), /7\/8/);
  const old = f.open();
  assert.equal(old.selected, jobs[8].token);
  f.click("right");
  assert.match(f.paint(), /8\/8/);
  f.click("dismiss");
  await f.run();
  assert.equal(f.requests.length, 0);
  assert.match(f.paint(), /7\/7/);
  assert.equal(jobs[9].stage, "sent");
  f.add({ wsl: "Debian" });
  assert.equal(f.open().selected, jobs[8].token);
});

test("reused processes, an interrupted handoff or a missing transcript never imply success", async () => {
  const f = fixture(), job = f.add();
  f.terminals[1].foreground.pid++;
  f.terminals[1].status = "working";
  f.host.reply = () => { throw Error("private"); };
  assert.doesNotMatch(f.paint(), /Worker running/);
  await f.run();
  assert.match(f.paint(), /Replies unavailable/);
  job.stage = "unconfirmed";
  assert.match(f.paint(), /Check both terminals/);
  assert.equal(f.timers.size, 0);
  const overlay = f.open();
  f.paint(overlay); await f.run();
  assert.match(f.paint(overlay), /Could not read/);
  assert.doesNotMatch(f.paint(overlay), /private/);
  assert.ok(!job.ready);
});
