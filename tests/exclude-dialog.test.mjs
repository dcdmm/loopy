import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom } from "./mod-view.mjs";

const source = name => new URL("../mods/file-explorer/" + name + ".js", import.meta.url);

async function fixture(saved, raw = JSON.stringify({ "files.exclude": saved }), overrides = {}) {
  const writes = [], clicks = new Map(), shared = new Map(), actions = [];
  const ids = new Set(), timers = new Set(), keys = new Map();
  const { cx, settle } = events();
  cx.timer.every = ms => {
    timers.add(ms);
    return { cancel: () => timers.delete(ms) };
  };
  cx.stop_propagation = () => {};
  const disk = { text: raw };
  const host = {
    appHome: () => "\\\\?\\C:\\Herdr",
    readTextFile: async () => disk.text,
    async writeTextFile(path, text, expected) {
      assert.equal(path, host.appHome() + "/loopy/settings.json");
      if (expected !== disk.text) throw Error("stale");
      disk.text = text;
      writes.push(JSON.parse(text));
    },
    shared: key => shared.get(key), setShared: (key, value) => shared.set(key, value),
    run: (name, opts) => actions.push([name, opts?.section]),
    theme: () => ({}), window: () => ({ platform: "windows" }), settings: () => ({}),
    updates: () => ({ app: {}, core: {}, mode: "off" }), telemetry: () => null,
    layouts: () => ["loopy"], layout: () => ({ title: "Loopy" }), themes: () => [], fonts: () => [],
    layoutOptions: () => ({}),
    exec: async () => ({ code: 0, stdout: "Ubuntu" }),
    hc: async () => ({ code: 0, stdout: '{"machines":[]}' }),
    props: () => ({ overlay: "test" }),
    closeOverlay: id => { assert.equal(id, "test"); dialog.close(); },
  };
  cx.focus_handle = () => ({ focus() {} });
  cx.write_to_clipboard = text => { cx.copied = text; };
  const field = ({ value = "" } = {}) => {
    const listeners = {};
    return {
      value: () => value,
      set_value(text) { value = text; listeners.change({}, cx); },
      setSilent(text) { value = text; }, set_step() {}, set_min() {}, set_max() {},
      on(name, fn) { listeners[name] = fn; }, submit() { listeners.submit({}, cx); },
      focus() {}, set_selected_range() {}, release() { this.released = true; },
    };
  };
  const node = () => {
    let id;
    const el = new Proxy({}, { get: (_, method) => (...args) => {
      if (method === "id") { id = args[0]; ids.add(id); }
      if (method === "when" && args[0]) args[1](el);
      if (method === "on_click") clicks.set(id, args[0]);
      if (method === "on_key_down") keys.set(id, args[0]);
      return el;
    } });
    return el;
  };
  const logic = functionsFrom(source("exclude"), { ...host },
    ["DEFAULT_EXCLUDES", "readExcludes", "publishExcludes", "validatePattern"]);
  const store = functionsFrom(source("exclude-store"), { ...host, ...logic },
    ["formatSettings", "parseSettings", "readSettings", "saveSettings", "settingsPath"]);
  const components = {
    div: node, svg: node, image: node, h_flex: node, v_flex: node, NumberInput: { new: node }, Popup: { new: node },
    v_virtual_list: node, Scrollbar: { vertical: node },
    Input: { new: node }, Editor: { new: node }, InputState: { new: field }, EditorState: { new: field },
    ScrollHandle: { new: () => ({ scroll_to_item() {}, release() {} }) },
  };
  const { HerdrSettings } = functionsFrom(source("herdr-settings"), {
    ...host, ...components, readTextFile: async () => "{}", ...overrides,
  }, ["HerdrSettings"]);
  const { TrashPanel } = functionsFrom(source("trash-panel"), { ...components }, ["TrashPanel"]);
  const { ExcludeDialog } = functionsFrom(source("exclude-dialog"), {
    ...host, ...logic, ...store, ...components, TrashPanel, HerdrSettings, ...overrides,
  }, ["ExcludeDialog"]);
  const dialog = new ExcludeDialog();
  dialog.init(cx);
  await settle();
  const render = () => {
    keys.clear();
    ids.clear();
    clicks.clear();
    dialog.render(cx);
    return ids;
  };
  const click = id => {
    render();
    assert.ok(clicks.has(id), id);
    clicks.get(id)({}, cx);
  };
  const key = (key, modifiers = {}) => { render(); keys.get("loopy-settings")({ key, modifiers }, cx); };
  return { dialog, input: dialog.input, click, writes, disk, actions, cx, settle, render, timers, key };
}

test("Files keeps edits local until Save and preserves disabled patterns when renamed", async () => {
  const { input, click, writes, settle } = await fixture({ "**/out": true, "**/target": true });
  click("toggle-0");
  click("edit-0");
  input.set_value("**/generated");
  click("exclude-Update");
  click("remove-1");
  input.set_value("**/*.log");
  input.submit();
  assert.deepEqual(writes, []);
  input.set_value("build");
  click("exclude-Save");
  await settle();
  assert.deepEqual(writes, [{ "files.exclude": { "**/generated": false, "**/*.log": true, build: true } }]);
  assert.ok(input.released);
});

test("Reset restores five defaults in the draft, Cancel discards them, and empty maps persist", async () => {
  const draft = await fixture({});
  draft.click("exclude-Reset");
  assert.equal(draft.dialog.rules.size, 5);
  draft.click("exclude-Cancel");
  assert.deepEqual(draft.writes, []);
  const other = await fixture({ "**/__pycache__": true });
  other.click("remove-0");
  other.click("exclude-Save");
  await other.settle();
  assert.deepEqual(other.writes, [{ "files.exclude": {} }]);
});

test("pasting a files.exclude map preserves boolean flags and rejects invalid drafts atomically", async () => {
  const { dialog, input, click, writes, settle } = await fixture({ keep: true });
  for (const text of ["keep", "../outside", '{"**/out":"false"}', '{"files.exclude":{', "x".repeat(201),
    JSON.stringify(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [String(i), true])))]) {
    input.set_value(text);
    click("exclude-Save");
    assert.ok(dialog.error);
    assert.deepEqual(writes, []);
    assert.deepEqual([...dialog.rules.keys()], ["keep"]);
  }
  input.set_value('// 不显示某些文件或文件夹\n"files.exclude": { "**/.idea": true, "**/target": false },');
  click("exclude-Import");
  assert.deepEqual(writes, []);
  click("exclude-Save");
  await settle();
  assert.deepEqual(writes, [{ "files.exclude": { "**/.idea": true, "**/target": false } }]);
});

test("List and JSON share a draft and preserve other settings across both views", async () => {
  const { dialog, input, click, writes, settle } = await fixture({}, '{"extra":42,"files.exclude":{}}');
  input.set_value("**/缓存");
  click("exclude-JSON");
  assert.deepEqual(JSON.parse(dialog.editor.value()), { extra: 42, "files.exclude": { "**/缓存": true } });
  dialog.editor.set_value('{"extra":43,"files.exclude":{"**/tmp":false}}');
  click("exclude-List");
  assert.deepEqual(Object.fromEntries(dialog.rules), { "**/tmp": false });
  click("exclude-enabled");
  click("toggle-0");
  assert.deepEqual(writes, []);
  click("exclude-Save");
  await settle();
  assert.deepEqual(writes, [{ extra: 43, "files.exclude": { "**/tmp": true }, "files.excludeEnabled": false }]);
  assert.ok(dialog.editor.released);
});

test("external changes win over a stale draft and Reload reads the latest file", async () => {
  const { disk, click, dialog, settle, writes } = await fixture({ old: true });
  click("remove-0");
  disk.text = '{"files.exclude":{"external":true}}';
  click("exclude-Save");
  await settle();
  assert.match(dialog.error, /changed on disk/);
  assert.deepEqual(writes, []);
  click("exclude-Reload");
  await settle();
  assert.deepEqual(Object.fromEntries(dialog.rules), { external: true });
  assert.equal(dialog.error, null);
});

test("broken JSON is editable without writing defaults or losing the draft", async () => {
  const { click, dialog, settle, writes } = await fixture({}, '{"files.exclude":');
  assert.equal(dialog.editor.value(), '{"files.exclude":');
  click("exclude-List");
  assert.ok(dialog.json && dialog.error);
  click("exclude-Save");
  assert.deepEqual(writes, []);
  dialog.editor.set_value('{"files.exclude":{"**/*.txt":true}}');
  click("exclude-Save");
  await settle();
  assert.deepEqual(writes, [{ "files.exclude": { "**/*.txt": true } }]);
});

test("all seven Windows settings sections stay in one dialog across Look, other pages and back", async () => {
  const { click, cx, actions, writes, dialog, settle, render, timers, key } = await fixture({});
  click("exclude-path");
  assert.equal(cx.copied, "C:\\Herdr\\loopy\\settings.json");
  assert.equal(dialog.herdr, undefined);
  const sections = ["files", "trash", "look", "machines", "alerts", "updates", "privacy"];
  for (const page of ["look", "trash", "machines", "alerts", "updates", "privacy", "files", "look", "files"]) {
    click("settings-" + page);
    await settle();
    const ids = render();
    const local = page === "files" || page === "trash";
    assert.deepEqual([...ids].filter(id => /^settings-(?!sections)/.test(id)), sections.map(id => "settings-" + id));
    assert.equal(dialog.herdr.section ?? dialog.section, page);
    assert.equal(ids.has("exclude-Save"), local);
    if (!local) {
      assert.ok(ids.has("st-body-" + page));
      key("s", { control: true });
    }
    assert.deepEqual([...timers], page === "machines" ? [3000] : page === "updates" ? [300] : []);
    assert.ok(!dialog.closed);
  }
  assert.deepEqual(actions, []);
  assert.deepEqual(writes, []);
});

test("Escape dismisses a font picker first and releases page state when the dialog closes", async () => {
  const { click, dialog, key, timers, writes, settle } = await fixture({});
  click("settings-look");
  await settle();
  click("st-f-font");
  assert.equal(dialog.herdr.picking, "font");
  key("escape");
  assert.equal(dialog.herdr.picking, null);
  assert.ok(!dialog.closed);
  click("settings-machines");
  key("escape");
  await settle();
  assert.ok(dialog.closed && dialog.herdr.fontInput.released && dialog.herdr.renameInput.released);
  assert.equal(timers.size, 0);
  assert.deepEqual(writes, []);
});

test("Look writes only the selected layout preference and never calls the Files save path", async () => {
  const disk = { current: '{"layouts":{"loopy":{"loopy_font":true}},"extra":123}' };
  const { click, writes, actions, settle, disk: files } = await fixture({ out: true }, undefined, {
    shared: () => "loopy",
    layout: () => ({ options: {
      loopy_scroll: { kind: "choice", label: "Scroll", default: "one", choices: [
        { label: "1/3", value: "one" }, { label: "2/3", value: "two" },
      ] },
    } }),
    readTextFile: async path => path.endsWith("/layouts/loopy.json") ? "{}" : disk.current,
    writeTextFile: async (path, next, expected) => {
      assert.equal(path, "\\\\?\\C:\\Herdr/settings.json");
      assert.equal(expected, disk.current);
      disk.current = next;
    },
  });
  const old = files.text;
  click("settings-look");
  await settle();
  click("st-opt-loopy_scroll-1");
  await settle();
  click("settings-files");
  assert.deepEqual(JSON.parse(disk.current), { layouts: { loopy: { loopy_font: true, loopy_scroll: "two" } }, extra: 123 });
  assert.deepEqual(actions, []);
  assert.equal(files.text, old);
  assert.deepEqual(writes, []);
});

test("returning from Machines rebuilds Trash for the active WSL distro", async () => {
  let distro = "Ubuntu";
  const calls = [];
  const { click, settle, dialog } = await fixture({}, undefined, {
    settings: () => ({ wsl: distro }),
    manageTrash: async (action, data, distro) => {
      calls.push([action, distro]);
      return { page: 1, pages: 1, items: [], totalBytes: 0, totalCount: 0 };
    },
  });
  click("settings-trash");
  await settle();
  click("settings-machines");
  await settle();
  distro = "Debian";
  click("settings-trash");
  await settle();
  assert.equal(dialog.trashDistro, "Debian");
  assert.deepEqual(calls, [["list", "Ubuntu"], ["list", "Debian"]]);
});

test("section navigation never silently discards a draft or reformats unedited JSON", async () => {
  const raw = '{"files.exclude": {"**/out":true}}';
  const { click, dialog, actions, writes } = await fixture({}, raw);
  click("exclude-JSON");
  assert.equal(dialog.editor.value(), raw);
  click("exclude-List");
  click("remove-0");
  click("settings-machines");
  assert.ok(dialog.error);
  assert.equal(dialog.rules.size, 0);
  assert.deepEqual(actions, []);
  assert.deepEqual(writes, []);
});

test("WSL Trash shares the Files draft and reads numeric values even before native change events", async () => {
  const original = { "files.exclude": { "out": true }, custom: 42 };
  const { click, dialog, writes, settle } = await fixture({}, JSON.stringify(original));
  click("toggle-0");
  click("settings-trash");
  const fields = dialog.trashPanel.inputs;
  assert.equal(fields.retentionDays.value(), "30");
  fields.retentionDays.setSilent("19");
  fields.maxSizeGB.setSilent("8");
  fields.intervalDays.setSilent("3");
  click("trash-autoClean");
  click("exclude-JSON");
  const draft = { "files.exclude": { out: false }, custom: 42,
    "files.trash": { autoClean: false, retentionDays: 19, maxSizeGB: 8, intervalDays: 3 } };
  assert.deepEqual(JSON.parse(dialog.editor.value()), draft);
  draft["files.trash"].maxSizeGB = 12;
  dialog.editor.set_value(JSON.stringify(draft));
  click("exclude-Settings");
  assert.equal(dialog.trashPanel.inputs.maxSizeGB.value(), "12");
  click("settings-files");
  assert.equal(dialog.trashPanel, null);
  assert.deepEqual(writes, []);
  click("exclude-Save");
  await settle();
  assert.deepEqual(writes, [draft]);
});

test("trash changes can be cancelled, invalid values and stale snapshots block saves", async () => {
  const { click, dialog, disk, writes, settle } = await fixture({});
  click("settings-trash");
  dialog.trashPanel.inputs.maxSizeGB.setSilent("0");
  click("settings-files");
  assert.equal(dialog.section, "trash");
  click("exclude-Save");
  assert.match(dialog.error, /whole number/);
  dialog.trashPanel.inputs.maxSizeGB.setSilent("6");
  disk.text = '{"files.exclude":{"new":true}}';
  click("exclude-Save");
  await settle();
  assert.match(dialog.error, /changed on disk/);
  click("exclude-Cancel");
  assert.deepEqual(writes, []);
});

test("trash actions reload the current distro, use the confirmed snapshot and do not save drafts", async () => {
  const calls = [], item = { path: "/home/file", ticket: "token", size: 1, deletedAt: 1 };
  const { click, dialog, writes, settle, cx } = await fixture({}, undefined, {
    settings: () => ({ wsl: "Ubuntu" }),
    async manageTrash(action, payload, distro) {
      calls.push([action, JSON.parse(JSON.stringify(payload)), distro]);
      if (action === "restore") throw Error("Name taken");
      if (action === "list") return { items: [item], totalBytes: 1, snapshot: "abc", totalCount: 1, page: 1, pages: 1 };
      return { removed: 1 };
    },
  });
  click("settings-trash");
  await settle();
  dialog.restoreItem(item, cx);
  await settle();
  assert.equal(dialog.trashMessage, "Name taken");
  click("trash-empty");
  assert.equal(calls.length, 3);
  click("trash-confirm-empty");
  await settle();
  assert.deepEqual(calls.map(c => c[0]), ["list", "restore", "list", "empty", "list"]);
  assert.deepEqual(calls[3], ["empty", { snapshot: "abc" }, "Ubuntu"]);
  assert.deepEqual(writes, []);
});
