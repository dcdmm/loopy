import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom, view } from "./mod-view.mjs";
import * as stats from "../mods/loopy-usage/stats.js";

const src = file => new URL(`../mods/loopy-usage/${file}.js`, import.meta.url);

test("remaining quotas distinguish low, depleted, missing and expired windows", () => {
  const report = { at: 1000, windows: [
    { label: "5h", remaining: 100, reset: 7000 },
    { label: "7d", remaining: 9, reset: 99000 },
    { label: "5h", group: "Claude + GPT", remaining: 0.2, reset: null },
    { label: "7d", group: "Claude + GPT", remaining: 10, reset: 1100 },
    { label: "5h", group: "Extra", remaining: 0, reset: 9999 },
    { label: "7d", group: "Extra", reset: 9999 },
    { label: "7d", group: "Model", remaining: 30, reset: 9999 },
  ] };
  const left = stats.windows(report, 1100);
  assert.deepEqual(left.map(r => r.text), ["100%", "9%", "<1%", "—", "0%", "—", "30%"]);
  assert.deepEqual(left.map(r => r.tone), ["ansi2", "ansi1", "ansi1", "dim", "ansi1", "dim", "ansi3"]);
  assert.deepEqual(stats.brief(left), left.slice(0, 2));
  assert.equal(stats.lowestRemaining(stats.brief(left)).label, "7d");
  assert.equal(stats.lowestRemaining(left).value, 0);
  assert.equal(stats.windows(report, 1900)[2].value, 0.2);
  assert.equal(stats.resetIn(1001, 1000), "1m");
  assert.equal(stats.resetIn(4600, 1000), "1h 0m");
  assert.equal(stats.resetIn(91000, 1000), "1d 1h");
});

test("the Python launcher is shared across reads and uses the active machine's paths", async () => {
  for (const wsl of ["Ubuntu", null]) {
    const calls = [], context = {};
    const reader = functionsFrom(src("reader"), {
      settings: () => ({ wsl }), app: () => ({ platform: "windows" }),
      appHome: () => "C:\\A User\\.config\\herdr-app",
      exec: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { code: 0, stdout: cmd === "wslpath" ? "/mnt/c/A User/.config/herdr-app/mods/loopy-usage\n" : '{"at":42}' };
      },
    }, ["checkQuotaOnce", "environment"]);
    assert.equal(calls.length, 0);
    for (const id of ["codex", "claude", "gemini"]) {
      assert.equal((await reader.checkQuotaOnce(id, context)).at, 42);
      assert.deepEqual(calls.at(-1), [
        ...(wsl ? ["python3"] : ["py", "-3"]), "-I", "-B",
        (wsl ? "/mnt/c" : "C:") + "/A User/.config/herdr-app/mods/loopy-usage/limits.py", id, "--once",
      ]);
    }
    assert.equal(reader.environment(), wsl ? "WSL · Ubuntu" : "Windows");
    assert.equal(calls.filter(c => c.includes("-c")).length, 1);
    assert.equal(calls.filter(c => c[0] === "wslpath").length, wsl ? 1 : 0);
    assert.equal(calls.length, wsl ? 5 : 4);
  }
});

const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(store = new Map(), env = "WSL · Ubuntu", now = 1_800_000_000_000) {
  const cx = { notify() {}, timer: {}, async sleep() {}, spawn(fn) { void fn(cx); } };
  const state = { now, visible: true, calls: [], labels: [], ids: [], icons: [], store };
  const clicks = {};
  function element() {
    let id;
    const el = new Proxy({}, { get: (_, name) => (...args) => {
      if (name === "id") { id = args[0]; state.ids.push(id); }
      if (["child", "tooltip", "accessibility_label"].includes(name) && typeof args[0] === "string") state.labels.push(args[0]);
      if (name === "when" && args[0]) args[1](el);
      if (name === "on_click") clicks[id] = () => args[0]({}, cx);
      return el;
    }});
    return el;
  }
  const icon = path => { state.icons.push(path); return element(); };
  cx.timer.every = (_ms, fn) => { state.tick = () => fn(cx); };
  const usage = view(src("main"), {
    ...stats, checking: () => false, app: () => ({ visible: state.visible }), environment: () => env,
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
      removeItem: key => store.delete(key),
    },
    nextCommand: () => new Promise(resolve => { state.command = resolve; }),
    Date: { now: () => state.now }, nowSeconds: () => state.now / 1000,
    h_flex: element, v_flex: element, div: element, svg: icon, image: icon,
    Popover: { new: element }, theme: () => ({}),
    checkQuotaOnce: async id => {
      state.calls.push(id);
      if (state.failure) return { error: state.failure };
      if (state.response) return state.response;
      return { at: state.now / 1000, windows: [{ label: "5h", remaining: 20, reset: state.now / 1000 + 60 }] };
    },
  });
  usage.init({}, cx);
  state.usage = usage;
  state.show = id => usage.show(id, cx);
  state.click = button => {
    for (const id of Object.keys(clicks)) delete clicks[id];
    const provider = stats.providers.find(p => p.id === usage.open);
    usage.onlineControls({}, provider, usage.items[usage.open]);
    const click = clicks["usage-" + button];
    assert.ok(click, "button visible: " + button);
    click();
    return click;
  };
  return state;
}

test("startup, opening panels, time changes and old refresh commands never start a client", async () => {
  const s = fixture();
  for (const id of ["codex", "gemini", "claude", null]) {
    s.show(id);
    s.usage.render();
  }
  s.visible = false;
  s.now += 600_000;
  s.tick();
  s.visible = true;
  s.tick();
  s.command("show");
  await settle();
  assert.equal(s.usage.open, "codex");
  s.command("refresh");
  await settle();
  s.usage.render();
  assert.deepEqual(s.calls, []);
});

test("the strip identifies clients by icon and keeps their names in hints and details", () => {
  for (const width of [380, 640, 1200]) {
    const s = fixture();
    s.usage.width = width;
    s.usage.render();
    assert.deepEqual(s.icons, ["icons/codex.svg", "icons/gemini.svg", "icons/claude.svg"]);
    assert.ok(!s.labels.some(text => ["Remaining", "Codex", "Gemini", "Claude", "Claude Code"].includes(text)));
    for (const p of stats.providers) assert.ok(s.labels.some(text => text.startsWith(p.name + "\n")));
    s.show("claude");
    s.usage.render();
    assert.ok(s.labels.includes("Claude Code"));
    assert.deepEqual(s.calls, []);
  }
});

test("the strip, popover and tooltip show remaining quota with no mode buttons", async () => {
  const s = fixture();
  s.show("codex");
  s.click("online");
  s.click("once");
  await settle();
  s.usage.render();
  assert.equal(s.labels.filter(text => text === "20%").length, 2);
  assert.ok(s.labels.some(text => /Last checked[\s\S]*20%/.test(text)));
  assert.ok(!s.labels.some(text => /\b(used|remaining)\b|80%/i.test(text)));
  assert.ok(!s.ids.some(id => id.startsWith("usage-mode-")));
});

test("one-time confirmation expires and is cancelled on dismiss, switching provider or close", async () => {
  const s = fixture();
  await settle();
  s.show("claude");
  s.click("online");
  s.click("cancel");
  s.click("online");
  s.show("gemini");
  s.click("online");
  s.show(null);
  s.show("gemini");
  s.click("online");
  s.now += 31_000;
  s.tick();
  await settle();
  assert.deepEqual(s.calls, []);
  s.click("online");
  const repeat = s.click("once");
  repeat();
  await settle();
  s.usage.render();
  assert.deepEqual(s.calls, ["gemini"]);
  assert.equal(s.usage.items.gemini.report.windows[0].remaining, 20);
  assert.equal(s.usage.pending, null);
  s.now += 60_000; // Passing the quota reset must not contact the CLI.
  s.tick();
  await settle();
  assert.equal(s.calls.length, 1);
  assert.equal(stats.windows(s.usage.items.gemini.report, s.now / 1000)[0].value, null);
});

test("reopening restores each last reading without invoking a client, until its own reset", async () => {
  const s = fixture();
  const at = s.now / 1000;
  s.response = { at, extra: "not stored", windows: [
    { label: "5h", remaining: 12, reset: at + 60, extra: "not stored" },
    { label: "7d", remaining: 79, reset: at + 600000 },
  ] };
  s.show("codex");
  s.click("online");
  s.click("once");
  await settle();
  s.response = { at, windows: [{ label: "5h", remaining: 0, reset: at + 18000 }] };
  s.show("gemini");
  s.click("online");
  s.click("once");
  await settle();
  assert.equal(s.store.size, 2);
  assert.ok([...s.store.values()].every(raw => !raw.includes("not stored")));

  const reopened = fixture(s.store, "WSL · Ubuntu", s.now + 7_200_000);
  reopened.usage.render();
  assert.ok(reopened.labels.includes("79%"));
  assert.ok(reopened.labels.includes("0%"));
  assert.ok(!reopened.labels.includes("12%"));
  assert.ok(reopened.labels.some(text => text.includes("Last checked " + stats.timeAt(at, true))));
  reopened.tick();
  reopened.show("codex");
  reopened.usage.render();
  assert.ok(reopened.labels.includes("—"));
  assert.deepEqual(reopened.calls, []);
  for (const env of ["Windows", "WSL · Debian"]) {
    const other = fixture(s.store, env);
    assert.equal(other.usage.items.codex.report, null);
    assert.deepEqual(other.calls, []);
  }
});

test("a damaged entry is isolated and does not cause an online check", () => {
  const s = fixture();
  s.store.set(s.usage.items.codex.key, "{");
  s.store.set(s.usage.items.gemini.key, JSON.stringify({ at: s.now / 1000, windows: [null, { label: "7d", remaining: 200 }] }));
  const reopened = fixture(s.store);
  reopened.usage.render();
  assert.equal(reopened.usage.items.codex.report, null);
  assert.equal(reopened.usage.items.gemini.report, null);
  assert.deepEqual(reopened.calls, []);
});

test("a failed check cannot queue a reconnect retry, and sign-out clears the snapshot", async () => {
  const s = fixture();
  await settle();
  s.show("codex");
  for (const failure of [null, "offline", "signed-out"]) {
    s.failure = failure;
    s.click("online");
    s.click("once");
    await settle();
    assert.equal(!!s.usage.items.codex.report, failure !== "signed-out");
    const reopened = fixture(s.store);
    assert.equal(!!reopened.usage.items.codex.report, failure !== "signed-out");
    assert.deepEqual(reopened.calls, []);
    s.now += stats.cooldown;
  }
  s.now += 600_000;
  s.failure = null;
  s.tick();
  await settle();
  assert.equal(s.calls.length, 3);
  assert.equal(s.usage.items.codex.report, null);
  assert.equal(s.store.size, 0);
});
