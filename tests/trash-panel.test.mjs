import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "./mod-view.mjs";

const source = new URL("../mods/file-explorer/trash-panel.js", import.meta.url);

// Exercise only the settings view. Model the native controls and prevent all
// operations from reaching a real trash directory or settings file.
function setup() {
  const actions = [], cx = { notify() {} };
  const item = { path: "/home/me/备份\nfile", size: 1024, deletedAt: 1700000000, ticket: "a" };
  const owner = {
    policy: { autoClean: true, retentionDays: 30, maxSizeGB: 5, intervalDays: 1 },
    trashAvailable: true, trashLoading: false, trashMessage: "",
    trashListing: { items: [item, { ...item, ticket: "b" }], totalCount: 41, totalBytes: 5242880, pages: 2, page: 1 },
    setPolicy(key, value) { this.policy[key] = value; },
    restoreItem(file) { actions.push(["restore", file.ticket]); },
    emptyTrash() { actions.push(["empty"]); },
    refreshTrash(_cx, page) { actions.push(["refresh", page]); },
  };
  let clicks, text, select;
  const node = () => {
    let id;
    const el = new Proxy({}, { get: (_, name) => (...args) => {
      if (name === "id") id = args[0];
      if (name === "child" && typeof args[0] === "string") text.push(args[0]);
      if (name === "when" && args[0]) args[1](el);
      if (name === "on_click") clicks.set(id, () => args[0]({}, cx));
      if (name === "on_item_click") select = args[0];
      return el;
    } });
    return el;
  };
  const field = ({ value }) => {
    const events = {};
    return {
      value: () => value,
      set_value(text) { value = text; events.change({}, cx); },
      on(event, handler) { events[event] = handler; },
      set_min(n) { this.min = n; }, set_max(n) { this.max = n; }, set_step(n) { this.step = n; },
      release() { this.released = true; },
    };
  };
  const { TrashPanel } = functionsFrom(source, {
    h_flex: node, v_flex: node, div: node, svg: node, InputState: { new: field },
    NumberInput: { new: node }, Scrollbar: { vertical: node },
    v_virtual_list(_id, count, _height, key, render) {
      assert.equal(key(0), owner.trashListing.items[0].ticket);
      render({ start: 0, end: count });
      return node();
    },
  }, ["TrashPanel"]);
  const panel = new TrashPanel(owner);
  const draw = () => {
    clicks = new Map();
    text = [];
    select = null;
    panel.render({});
    return { text, get: id => clicks.get("trash-" + id), select: ticket => select(ticket, cx) };
  };
  const click = id => draw().get(id)();
  return { owner, panel, actions, draw, click };
}

test("trash settings bind each bounded numeric field, reject invalid drafts and preserve values while off", () => {
  const { owner, panel, click } = setup();
  for (const [name, max] of [["retentionDays", 3650], ["maxSizeGB", 1024], ["intervalDays", 365]]) {
    const input = panel.inputs[name];
    assert.equal(input.value(), String(owner.policy[name]));
    assert.deepEqual([input.min, input.max, input.step], [1, max, 1]);
    input.set_value(String(max));
    assert.equal(owner.policy[name], max);
    for (const text of ["0", " ", "-1", "1.5", "5e2", "7 days", String(max + 1)]) {
      input.set_value(text);
      assert.throws(() => panel.validate(), /whole number/);
      assert.equal(owner.policy[name], max);
    }
    click("autoClean");
    assert.equal(owner.policy.autoClean, false);
    input.set_value("1");
    assert.doesNotThrow(() => panel.validate());
    click("autoClean");
    assert.equal(owner.policy[name], 1);
  }
  panel.close();
  assert.ok(Object.values(panel.inputs).every(field => field.released));
});

test("a selected receipt distinguishes identical paths and stale restore clicks never act on a replacement", () => {
  const { draw, owner, actions, click } = setup();
  const initial = draw();
  assert.ok(initial.text.includes("41 items · 5 MB"));
  assert.ok(initial.text.includes("备份\\nfile"));
  assert.ok(initial.text.includes("1 KB"));
  assert.equal(initial.get("restore"), undefined);
  initial.select("b");
  const restore = draw().get("restore");
  restore();
  owner.trashListing = { ...owner.trashListing };
  restore();
  draw().select("a");
  click("restore");
  assert.deepEqual(actions, [["restore", "b"], ["restore", "a"]]);
});

test("empty requires confirmation for the whole listing and rejects stale or repeated clicks", () => {
  const { draw, owner, actions, click } = setup();
  click("empty");
  assert.match(draw().text.join(" "), /Permanently delete 41 items.*all pages/);
  click("cancel-empty");
  assert.deepEqual(actions, []);
  click("empty");
  const stale = draw().get("confirm-empty");
  owner.trashListing = { ...owner.trashListing };
  stale();
  assert.deepEqual(actions, []);
  click("empty");
  const confirm = draw().get("confirm-empty");
  confirm();
  confirm();
  assert.deepEqual(actions, [["empty"]]);
});

test("paging and refresh discard the selection and disable nonexistent pages", () => {
  const { draw, owner, actions, click } = setup();
  assert.equal(draw().get("previous"), undefined);
  draw().select("a");
  click("next");
  owner.trashListing = { ...owner.trashListing, page: 2 };
  assert.equal(draw().get("restore"), undefined);
  assert.equal(draw().get("next"), undefined);
  click("previous");
  click("refresh");
  assert.deepEqual(actions, [["refresh", 2], ["refresh", 1], ["refresh", undefined]]);
});

test("empty, unavailable and loading views keep the policy editable without destructive controls", () => {
  const { draw, owner } = setup();
  owner.trashListing = { items: [], totalBytes: 0, totalCount: 0 };
  assert.equal(draw().get("empty"), undefined);
  owner.trashListing = null;
  owner.trashMessage = "Could not load trash";
  assert.ok(draw().text.includes(owner.trashMessage));
  assert.ok(draw().get("refresh"));
  owner.trashLoading = true;
  assert.equal(draw().get("refresh"), undefined);
  owner.trashAvailable = false;
  const screen = draw();
  assert.ok(screen.get("autoClean"));
  assert.match(screen.text.join(" "), /Switch to WSL/);
  assert.equal(screen.get("empty"), undefined);
});
