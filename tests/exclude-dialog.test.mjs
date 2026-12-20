import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom } from "./mod-view.mjs";

const source = name => new URL("../mods/file-explorer/" + name + ".js", import.meta.url);

async function fixture(saved, raw = JSON.stringify({ "files.exclude": saved })) {
  const writes = [], clicks = new Map(), shared = new Map(), actions = [];
  const { cx, settle } = events();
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
    run: (name, opts) => actions.push([name, opts.section]),
    theme: () => ({}), window: () => ({ platform: "windows" }), settings: () => ({}),
    props: () => ({ overlay: "test" }),
    closeOverlay: id => { assert.equal(id, "test"); dialog.close(); },
  };
  cx.focus_handle = () => ({});
  cx.write_to_clipboard = text => { cx.copied = text; };
  const field = ({ value = "" }) => {
    const listeners = {};
    return {
      value: () => value,
      set_value(text) { value = text; listeners.change({}, cx); },
      on(name, fn) { listeners[name] = fn; }, submit() { listeners.submit({}, cx); },
      focus() {}, set_selected_range() {}, release() { this.released = true; },
    };
  };
  const node = () => {
    let id;
    const el = new Proxy({}, { get: (_, method) => (...args) => {
      if (method === "id") id = args[0];
      if (method === "when" && args[0]) args[1](el);
      if (method === "on_click") clicks.set(id, args[0]);
      return el;
    } });
    return el;
  };
  const logic = functionsFrom(source("exclude"), { ...host },
    ["DEFAULT_EXCLUDES", "readExcludes", "publishExcludes", "validatePattern"]);
  const store = functionsFrom(source("exclude-store"), { ...host, ...logic },
    ["formatSettings", "parseSettings", "readSettings", "saveSettings", "settingsPath"]);
  const { ExcludeDialog } = functionsFrom(source("exclude-dialog"), {
    ...host, ...logic, ...store, div: node, svg: node, h_flex: node, v_flex: node,
    Input: { new: node }, Editor: { new: node }, InputState: { new: field }, EditorState: { new: field },
    ScrollHandle: { new: () => ({ scroll_to_item() {}, release() {} }) },
  }, ["ExcludeDialog"]);
  const dialog = new ExcludeDialog();
  dialog.init(cx);
  await settle();
  const click = id => {
    clicks.clear();
    dialog.render();
    assert.ok(clicks.has(id), id);
    clicks.get(id)({}, cx);
  };
  return { dialog, input: dialog.input, click, writes, disk, actions, cx, settle };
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

test("the path copies in Windows form and the other sections open native settings", async () => {
  const { click, cx, actions, writes } = await fixture({});
  click("exclude-path");
  assert.equal(cx.copied, "C:\\Herdr\\loopy\\settings.json");
  click("settings-look");
  assert.deepEqual(actions, [["app.settings", "look"]]);
  assert.deepEqual(writes, []);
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
