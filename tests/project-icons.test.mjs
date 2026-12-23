import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { events, functionsFrom, view } from "./mod-view.mjs";
import * as catalog from "../mods/loopy-projects/catalog.js";
import { jump } from "../mods/loopy-projects/tree.js";

const src = name => new URL("../mods/loopy-projects/" + name + ".js", import.meta.url);
const emoji = [...catalog.labels, ...catalog.general];
const values = rows => Array.from(rows).flatMap(group => group.items.map(item => item.value));
const plain = obj => JSON.parse(JSON.stringify(obj));
const focus = () => ({ focus() {} });
const space = { id: "p", name: "项目 🚀", machine: null, folder: "/repo", named: true };

function field() {
  const handlers = {};
  let value = "";
  return {
    on(type, fn) { handlers[type] = fn; }, fire(type, cx) { handlers[type]?.({}, cx); },
    set_value(text) { value = text; }, value: () => value,
    set_selected_range(range) { this.selection = plain(range); },
    focus() { this.focused = true; },
    blur() { if (this.focused) { this.focused = false; this.fire("blur"); } },
  };
}

function ui() {
  const ids = new Map(), pictures = [], text = [];
  function element() {
    const target = {};
    const proxy = new Proxy(target, { get: (_, prop) => (...args) => {
      if (prop === "id") ids.set(args[0], target);
      if (prop === "child" && typeof args[0] === "string") text.push(args[0]);
      if (prop === "when" && args[0]) args[1](proxy);
      if (prop.startsWith("on_")) {
        target[prop + (args.length === 2 ? "_" + args[0] : "")] = args.at(-1);
      }
      return proxy;
    } });
    return proxy;
  }
  return {
    ids, pictures, text, div: element, h_flex: element, v_flex: element, icon: element,
    Input: { new: element }, InputState: { new: field },
    image: path => { pictures.push(path); return element(); },
  };
}

test("the picker keeps one row per group and only shows curated icons", () => {
  for (const section of [catalog.icons, catalog.labels, catalog.general]) {
    assert.equal(section.length, 6);
    assert.equal(new Set(section.map(group => group.name)).size, 6);
    for (const group of section) assert.equal(group.items.length, 8, group.name);
  }
  const items = values(catalog.icons);
  assert.equal(new Set(items).size, 48);
  assert.equal(new Set(values(emoji)).size, 96);
  for (const value of items) {
    const path = catalog.iconPath(value);
    if (!path.startsWith("icons/")) assert.ok(existsSync(new URL("../" + path, import.meta.url)), path);
  }
  for (const value of values(emoji)) {
    assert.ok(catalog.validIcon(value), value);
    assert.equal(catalog.iconPath(value), null);
  }
  assert.equal(values(catalog.matches(catalog.icons, "abap")).length, 0);
  assert.equal(catalog.iconPath("abap"), "mods/better-icons/icons/abap.svg");
});

test("category searches retain row order, short names and common labels are unambiguous", () => {
  const icons = text => values(catalog.matches(catalog.icons, text));
  const symbols = text => values(catalog.matches(emoji, text));
  assert.deepEqual(icons("ai"), ["codex", "claude", "antigravity", "gemini-ai", "copilot", "cursor", "opencode", "agent"]);
  assert.deepEqual(icons("人工智能"), icons("AI"));
  assert.deepEqual(icons("AI google"), ["antigravity", "gemini-ai"]);
  assert.deepEqual(icons("GO"), ["go"]);
  assert.equal(icons("Git")[0], "git");
  assert.deepEqual(icons("AGY"), ["antigravity"]);
  assert.deepEqual(symbols("ai"), ["🤖", "🧠"]);
  assert.deepEqual(symbols("标签"), values(catalog.labels));
  assert.deepEqual(symbols("蓝"), ["🔵", "🟦", "💙"]);
  assert.deepEqual(symbols("优先级 紧急"), ["‼️"]);
  assert.deepEqual(symbols("状态 完成"), ["✅"]);
  assert.deepEqual(symbols("置顶"), ["📌"]);
  assert.deepEqual(symbols("河狸"), ["🦫"]);
  assert.deepEqual(symbols("rocket"), ["🚀"]);
});

test("the picker still accepts a single pasted emoji outside the curated list", () => {
  for (const value of ["👩🏽‍💻", "👨‍👩‍👧‍👦", "🇨🇳", "#️⃣", "🏳️‍🌈", "❤️", "🥹"]) {
    assert.deepEqual(values(catalog.matches(catalog.icons, " " + value + " ")), [value]);
  }
  for (const value of ["../outside", "abc/../../icons", "😃😃", "👩🏽‍💻xx", "😅\u200D", "C:\\test", {}, null]) {
    assert.equal(catalog.validIcon(value), false);
  }
});

test("keycap labels draw one readable character at picker and sidebar sizes", () => {
  const text = [];
  const element = new Proxy({}, { get: (_, method) => arg => {
    if (method === "child") text.push(arg);
    return element;
  } });
  const { customMark } = functionsFrom(src("icons"), { ...catalog, h_flex: () => element }, ["customMark"]);
  customMark("1️⃣", 23);
  customMark("8️⃣", 17);
  customMark("🏷️", 17);
  assert.deepEqual(text, ["1", "8", "🏷️"]);
});

test("icon selection survives rename, searches both emoji sections and resets without touching colors", () => {
  const { cx } = events(), host = ui(), key = catalog.iconKey(space, "windows");
  const store = new Map([["space.colors", { p: "ansi5" }]]), closed = [];
  let present = true;
  const { IconPicker } = functionsFrom(src("icons"), {
    ...catalog, ...host, spaces: () => present ? [space] : [], shared: k => store.get(k),
    setShared: (k, v) => store.set(k, v), closeOverlay: id => closed.push(id),
  }, ["IconPicker"]);
  const create = () => new IconPicker({ iconPicker: { id: space.id, name: space.name, key }, overlay: "test" });
  let picker = create();
  picker.render({});
  assert.equal(host.pictures.length, 48);
  assert.deepEqual(host.text, [space.name, "Icons", "Emoji", "Reset"]);
  assert.equal(host.ids.has("chevron-right"), false);
  picker.input.set_value("python");
  picker.input.fire("change", cx);
  picker.input.fire("submit", cx);
  assert.equal(store.get(key), "python");
  assert.equal(catalog.iconKey({ ...space, name: "renamed", folder: "/elsewhere" }, "windows"), key);
  for (const k of [catalog.iconKey(space, "wsl:Ubuntu"), catalog.iconKey({ ...space, id: "q" }, "windows"),
    catalog.iconKey({ ...space, machine: "ssh" }, "windows")]) assert.notEqual(k, key);
  picker = create();
  picker.render({});
  host.ids.get("tab-Emoji").on_click({}, cx);
  picker.render({});
  assert.ok(host.ids.has("choice-🏷️") && !host.ids.has("choice-🚀"));
  picker.input.set_value("火箭");
  picker.input.fire("change", cx);
  picker.render({});
  assert.deepEqual(values(picker.rows), ["🚀"]);
  host.ids.get("clear-query").on_click({}, cx);
  assert.equal(picker.rows, catalog.labels);
  host.ids.get("tab-General").on_click({}, cx);
  picker.render({});
  assert.ok(emoji.every(group => !host.text.includes(group.name)));
  host.ids.get("choice-🚀").on_click();
  assert.equal(store.get(key), "🚀");
  picker = create();
  assert.ok(picker.showEmoji && picker.general);
  picker.render({});
  host.ids.get("tab-Labels").on_click({}, cx);
  assert.equal(picker.rows, catalog.labels);
  picker.input.set_value("👩🏽‍💻");
  picker.input.fire("change", cx);
  picker.input.fire("submit", cx);
  assert.equal(store.get(key), "👩🏽‍💻");
  create().render({});
  host.ids.get("reset-icon").on_click();
  assert.equal(store.get(key), null);
  present = false;
  create().choose("git");
  assert.equal(store.get(key), null);
  assert.equal(closed.length, 5);
  assert.deepEqual(store.get("space.colors"), { p: "ansi5" });
  store.set(key, "abap");
  const old = create();
  old.render({});
  assert.equal(old.current, "abap");
  assert.ok(host.pictures.includes("mods/better-icons/icons/abap.svg"));
  assert.equal(store.get(key), "abap");
});

test("context menu retains worktree, color, rename and close actions for the clicked space", async () => {
  const actions = [], opened = [], { cx, settle } = events();
  const { ProjectMenu } = functionsFrom(src("menu"), {
    ...functionsFrom(src("spaces"), {}, ["PALETTE"]),
    formatShortcut() {}, keys: () => [], window: () => ({}), checkout: async () => ({ top: "/repo", linked: true }),
    spaces: () => [space], openIcons: target => opened.push(target), openOverlay: spec => opened.push(spec),
    closeOverlay() {}, run: (...args) => actions.push(args),
    shared: () => ({ other: "ansi4" }), setShared: (...args) => actions.push(args),
  }, ["ProjectMenu"]);
  const target = { id: space.id, key: "p-key", name: space.name };
  const menu = new ProjectMenu({ projectMenu: target, cwd: space.folder }, { ...cx, focus_handle: focus });
  assert.deepEqual(Array.from(menu.items(), item => item.label), ["Rename", "Change Icon…", "Color", "Add to Agent…", "Close"]);
  await settle();
  const items = Object.fromEntries(menu.items().map(i => [i.label, i]));
  items["Change Icon…"].click();
  assert.equal(opened[0], target);
  items["Remove worktree"].click();
  assert.deepEqual(plain(opened[1].props), { space: "p", action: "remove" });
  items["Add to Agent…"].click();
  assert.deepEqual(plain(opened[2].props.agentMessage.attachments),
    [{ label: space.name, source: "Project · " + space.name + " · /repo" }]);
  const remote = new ProjectMenu({ projectMenu: target, cwd: "/other", machine: "remote" }, { ...cx, focus_handle: focus });
  assert.ok(!remote.items().some(i => i.label === "Add to Agent…"));
  items.Rename.click();
  menu.chooseColor("ansi1");
  assert.deepEqual(plain(actions), [["space.rename", { id: "p" }], ["space.colors", { other: "ansi4", p: "ansi1" }]]);
});

test("project cards stay dismissed across menu actions until the pointer returns to the list", async () => {
  const host = ui(), cards = [], menus = [];
  const cx = { focus_handle: focus, notify() {}, stop_propagation() {} };
  // Each Herdr copy runs its own module with access to the same window globals.
  const globals = {};
  const create = options => view(src("main"), {
    ...host, globalThis: globals, props: () => options,
    ProjectMenu: class {}, IconPicker: class {}, Note: class {}, TerminalColorMenu: class {},
    projectMark: (_t, label) => ({ label, mark: host.div() }),
    openMenu: node => menus.push(node.space.id),
    withCard: (_t, node, el) => { cards.push(node.space.id); return el; },
  });
  const panel = create();
  let id = 0;
  const popup = props => {
    const overlay = create({ overlay: "popup-" + ++id, ...props });
    overlay.init({}, cx);
    return overlay;
  };
  const draw = () => {
    cards.length = 0;
    for (const id of ["p", "q"]) {
      panel.project({}, { key: "project-" + id, space: { ...space, id }, children: [], counts: {} }, 0, false, {});
    }
    return [...cards];
  };
  const move = () => host.ids.get("project-q").on_mouse_move({}, cx);
  assert.deepEqual(draw(), ["p", "q"]);
  host.ids.get("project-p").on_mouse_down_right({}, cx);
  assert.deepEqual(menus, ["p"]);
  assert.deepEqual(draw(), []);
  const menu = popup({ projectMenu: space });
  move();
  assert.deepEqual(draw(), []);
  const picker = popup({ iconPicker: space });
  await menu.close(cx);
  move();
  assert.deepEqual(draw(), []);
  await picker.close(cx);
  assert.deepEqual(draw(), []);
  move();
  assert.deepEqual(draw(), ["p", "q"]);
  panel.beginRename(space, cx);
  move();
  assert.deepEqual(draw(), []);
  panel.finishRename(false, cx);
  move();
  assert.deepEqual(draw(), ["p", "q"]);
  panel.rail = true;
  for (const props of [{ projectMenu: space }, { note: {} }, { target: { terminal: "t" } }]) {
    // A menu opened outside the sidebar can leave its previous rows mounted.
    draw();
    const overlay = popup(props);
    move();
    assert.equal(panel.cardsPaused, true);
    assert.deepEqual(draw(), []);
    await overlay.close(cx);
    move();
    assert.deepEqual(draw(), ["p", "q"]);
  }
});

test("only double-clicking the name edits inline, Enter and blur save once, Escape cancels", () => {
  const host = ui(), actions = [], cx = { focus_handle: focus, notify() {}, stop_propagation() {} };
  let all = [space];
  const panel = view(src("main"), {
    ...host, spaces: () => all, jump, run: (...args) => actions.push(args),
    withCard: (_t, _node, el) => el, projectMark: () => ({ label: space.name, mark: host.div() }),
  });
  const node = { key: "project-p", space, children: [], counts: {}, index: 0 };
  const draw = () => panel.project({}, node, 0, false, {});
  draw();
  const name = host.ids.get("name-p"), row = host.ids.get("project-p");
  name.on_mouse_down_left({ click_count: 1 }, cx);
  row.on_mouse_down_left({}, cx);
  row.on_mouse_up_left({}, cx);
  assert.ok(!panel.edit);
  assert.deepEqual(plain(actions.pop()), ["space.select", { id: "p" }]);
  const start = () => { name.on_mouse_down_left({ click_count: 2 }, cx); draw(); };
  start();
  row.on_mouse_up_left({}, cx);
  assert.equal(actions.length, 0);
  assert.deepEqual(panel.nameInput.selection, { start: 0, end: space.name.length });
  panel.nameInput.set_value("测试");
  host.ids.get("edit-name-p").on_key_down({ key: "escape" }, cx);
  assert.equal(actions.length, 0);
  start();
  panel.nameInput.set_value("  新项目  ");
  panel.nameInput.fire("submit", cx);
  assert.deepEqual(plain(actions.splice(0)), [["space.rename", { id: "p", name: "新项目" }]]);
  start();
  panel.nameInput.set_value("  ");
  panel.nameInput.fire("blur", cx);
  assert.deepEqual(plain(actions.pop()), ["space.rename", { id: "p", name: "" }]);
  start();
  panel.nameInput.set_value("stale");
  all = [{ ...space, name: "changed elsewhere" }];
  panel.nameInput.fire("submit", cx);
  assert.equal(actions.length, 0);
  row.on_mouse_down_left({}, cx);
  panel.project({}, { ...node, key: "project-q", index: 1, space: { ...space, id: "q" } }, 0, false, {});
  const next = host.ids.get("project-q");
  next.on_mouse_move({}, cx);
  next.on_mouse_up_left({}, cx);
  assert.deepEqual(plain(actions.pop()), ["space.move", { id: "p", index: 2 }]);
});
