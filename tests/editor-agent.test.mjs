import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-editor/${name}.js`, import.meta.url);

// Exercise the right-click wrapper and the editor's real popup handoff.
// No native editor, clipboard, shares, Sessions or Agent processes are used.
function fixture({ markdown, aside, on = null } = {}) {
  const { cx, settle } = events();
  const overlays = [], notices = [], writes = [], copied = [], shared = new Map();
  const host = { wsl: "Ubuntu" }, handlers = new Map();
  let props = {}, pick;
  cx.focus_handle = () => ({ focus() {} });
  cx.stop_propagation = () => {};
  cx.write_to_clipboard = text => copied.push(text);
  function element() {
    let id;
    const el = new Proxy({}, { get: (_, key) => (...args) => {
      if (key === "id") id = args[0];
      if (key === "when" && args[0]) args[1](el);
      if (key === "on_mouse_down" && args[0] === "right") handlers.set(id, args[1]);
      if (key === "on_selection_change") pick = args[0];
      if (key === "on_click") handlers.set(id, args[0]);
      return el;
    } });
    return el;
  }
  const api = {
    div: element, v_flex: element, h_flex: element, Editor: { new: element }, TextView: { markdown: element },
    theme: () => ({}), settings: () => host, props: () => props, previews: { binary: () => false },
    edit: functionsFrom(source("edit"), {}, ["position"]),
    shared: key => shared.get(key), setShared(key, value) { shared.set(key, value); writes.push(value); },
    openOverlay: spec => overlays.push(spec), closeOverlay: () => {}, notify: n => notices.push(n.title),
  };
  const editor = view(source("main"), api);
  const side = { k: 1, active: aside ? "preview" : "tab", find: { open: false } };
  const state = { value: () => "skip\n💡\n  你好🚀\nend", selected_range: () => ({ start: 8, end: 15 }) };
  const doc = { id: "tab", n: 1, side, name: "demo.md", path: "/private/demo.md", on, state,
    kind: markdown ? "markdown" : null, markdown, preview: markdown && !aside, head: null, text: "skip\n**hello**" };
  const tab = aside ? { id: "preview", n: 2, side, of: doc } : doc;
  Object.assign(editor, { docs: aside ? [doc, tab] : [doc], cur: side, editor: "test", seen: {},
    acts: () => [], strip: element, statusBar: element, tools: element });
  editor.sideView({}, side, false, 0, cx);
  return {
    overlays, notices, copied, writes, host, state, doc, tab, side,
    select: s => pick(s, cx),
    right: () => handlers.get(`fe-${markdown ? "view" : "text"}-${tab.n}`)({}, cx),
    async choose(action) {
      props = { ...overlays[0].props, overlay: "editor-menu" };
      const menu = view(source("main"), api);
      menu.init({}, cx);
      menu.render(cx);
      handlers.get("fe-menu-" + action)({}, cx);
      editor.requests(cx);
      await settle();
    },
  };
}

test("Add to Agent quotes the unsaved native UTF-16 selection, only after an explicit choice", async () => {
  const f = fixture();
  f.right();
  assert.equal(f.overlays.length, 1);
  assert.equal(f.overlays[0].mod, "file-editor");
  assert.doesNotMatch(JSON.stringify(f.overlays[0]), /你好|private/);
  f.state.selected_range = () => ({ start: 0, end: 0 });
  await f.choose("add-to-agent");
  assert.deepEqual(JSON.parse(JSON.stringify(f.overlays[1])), {
    mod: "loopy-sessions", kind: "dialog", width: 520, modal: true,
    props: { agentMessage: { attachments: [{ label: "demo.md:3", text: "  你好🚀\n", source: "Code · /private/demo.md:3" }] } },
  });
  assert.doesNotMatch(JSON.stringify(f.writes), /你好|private|demo.md/);
  assert.deepEqual(f.copied, []);
});

test("Markdown selections quote visible text and keep the source and side preview separate", async () => {
  for (const aside of [false, true]) {
    const f = fixture({ markdown: true, aside });
    f.select({ range: { start: 5, end: 14 }, text: "hello" });
    if (aside) assert.equal(f.doc.picked, undefined);
    f.right();
    f.select(null);
    await f.choose("add-to-agent");
    assert.equal(f.overlays[1].props.agentMessage.attachments[0].text, "hello");
    assert.equal(f.overlays[1].props.agentMessage.attachments[0].source, "Markdown · /private/demo.md:2");
  }
});

test("empty, remote and outdated Markdown selections offer no forwarding", () => {
  const f = fixture();
  f.state.selected_range = () => ({ start: 0, end: 0 });
  f.right();
  f.state.selected_range = () => ({ start: 8, end: 10 });
  f.right();
  const remote = fixture({ on: "server" });
  remote.right();
  const stale = fixture({ markdown: true, aside: true });
  stale.select({ text: "old" });
  stale.doc.text = "changed";
  stale.right();
  assert.equal(f.overlays.length + remote.overlays.length + stale.overlays.length, 0);
});

test("copy, oversized selections, changed tabs and changed hosts never open an Agent draft", async () => {
  for (const mode of ["copy", "large", "tab", "host"]) {
    const f = fixture();
    if (mode === "large") {
      f.state.value = () => "a".repeat(12001);
      f.state.selected_range = () => ({ start: 0, end: 12001 });
    }
    f.right();
    if (mode === "tab") f.side.active = "other";
    if (mode === "host") f.host.wsl = "other";
    await f.choose(mode === "copy" ? "copy-selection" : "add-to-agent");
    assert.equal(f.overlays.length, 1);
    assert.deepEqual(f.copied, mode === "copy" ? ["  你好🚀\n"] : []);
    if (mode === "large") assert.match(f.notices[0], /12,000/);
  }
});

test("multi-line code ranges exclude the next line when selection ends at its first column", async () => {
  const f = fixture();
  f.state.selected_range = () => ({ start: 5, end: 15 });
  f.right();
  await f.choose("add-to-agent");
  const [item] = f.overlays[1].props.agentMessage.attachments;
  assert.equal(item.label, "demo.md:2-3");
  assert.equal(item.source, "Code · /private/demo.md:2-3");
  assert.equal(item.text, "💡\n  你好🚀\n");
});
