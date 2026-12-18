import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL("../mods/" + name + ".js", import.meta.url);
const json = name => JSON.parse(readFileSync(new URL("../" + name + ".json", import.meta.url)));
const header = source("git-diff/pane-header");
const terminal = { tab: "here", pane: "shell", terminal: "t1" };
const editor = { tab: "here", pane: "edit", mod: "file-editor" };
const git = { tab: "here", pane: "review", mod: "git-diff" };

test("the visible panes select the compact frame only when an editor or Git is shown", () => {
  const { paneFrame } = functionsFrom(header, {}, ["paneFrame"]);
  const layout = json("layouts/loopy");
  const find = node => node.id === "pane-frames" ? node : node.children?.map(find).find(Boolean);
  const frames = find(layout);
  const frame = (...panes) => frames.children.find(c => c.id === paneFrame(panes));
  assert.equal(frame(terminal).content.pane.header.content.mod, "git-diff");
  assert.notEqual(frame(terminal).content.pane.header.reveal, "hover");
  assert.equal(frame({ ...terminal, zoomed: true }, editor), frame(terminal));
  assert.notEqual(frame(terminal).movable, false);
  for (const pane of [editor, git]) {
    const mixed = frame(terminal, pane);
    assert.equal(mixed, frame(pane));
    assert.equal(mixed.movable, false);
    assert.equal(mixed.content.pane.header.reveal, "hover");
    assert.equal(mixed.content.pane.header.content.mod, "git-diff");
    for (const patch of Object.values(layout.options.pane_gaps.set)) assert.deepEqual(patch[mixed.id], patch.main);
  }
});

function host(panes) {
  const controls = new Map(), commands = [];
  function element() {
    const node = {};
    const el = new Proxy(node, { get: (_, method) => (...args) => {
      if (method === "when" && args[0]) args[1](el);
      if (method === "id") controls.set(args[0], node);
      node[method] = args[0];
      return el;
    } });
    return el;
  }
  return {
    ...functionsFrom(source("git-diff/terminal-colors"), {
      settings: () => ({}), shared: () => null,
    }, ["terminalColors"]),
    controls, commands, panes: () => panes, theme: () => ({}), svg: element, div: element, h_flex: element,
    run(name, args) { commands.push([name, args.pane, args.direction]); },
    click(id) { controls.get(id).on_click({}, { stop_propagation() {}, notify() {} }); },
  };
}

test("mixed panes keep terminal splits and leave the editor and Git headers empty", () => {
  const ui = host([terminal, editor, git]);
  const p = view(header, ui);
  for (const pane of [editor, git]) {
    p.init(pane);
    p.render();
    assert.equal(ui.controls.size, 0);
  }
  p.init(terminal);
  p.render();
  ui.controls.get("loopy-pane-shell").on_hover(true, { notify() {} });
  p.render();
  for (const action of ["split-right", "split-down", "zoom", "close"]) ui.click("loopy-" + action + "-shell");
  assert.deepEqual(ui.commands, [
    ["pane.split", "shell", "right"], ["pane.split", "shell", "down"],
    ["pane.zoom", "shell", undefined], ["pane.close", "shell", undefined],
  ]);
});

test("only terminal splits use the current Projects launcher and dispatch just once", () => {
  const other = { tab: "here", pane: "other", mod: "notes" };
  const ui = host([terminal, other]);
  const owner = Symbol.for("loopy-projects.launcher"), splits = [];
  const globals = {};
  const p = view(header, { ...ui, globalThis: globals });
  p.hovered = true;
  for (const pane of [terminal, other]) {
    p.init(pane);
    p.render();
  }
  globals[owner] = { split(args) { splits.push({ ...args }); } };
  ui.click("loopy-split-right-shell");
  ui.click("loopy-split-down-shell");
  ui.click("loopy-zoom-shell");
  ui.click("loopy-close-shell");
  ui.click("loopy-split-right-other");
  globals[owner] = {}; // Older Projects builds have no split method.
  ui.click("loopy-split-down-shell");
  delete globals[owner];
  ui.click("loopy-split-right-shell");
  assert.deepEqual(splits, [{ pane: "shell", direction: "right" }, { pane: "shell", direction: "down" }]);
  assert.deepEqual(ui.commands, [
    ["pane.zoom", "shell", undefined], ["pane.close", "shell", undefined],
    ["pane.split", "other", "right"], ["pane.split", "shell", "down"], ["pane.split", "shell", "right"],
  ]);
});

test("editor groups share a single set of controls targeting the editor pane", () => {
  const ui = host([{ ...editor, tab: "other", pane: "other-editor" }, terminal, editor]);
  const p = view(source("file-editor/main"), ui);
  p.tab = "here";
  p.sides = [{}, {}];
  for (const dir of ["right", "down"]) {
    p.split = { dir };
    assert.deepEqual(p.sides.map(side => p.paneControls({}, side).length), dir === "right" ? [0, 2] : [2, 0]);
  }
  ui.click("fe-pane-zoom");
  ui.click("fe-pane-close");
  assert.deepEqual(ui.commands.map(c => c.slice(0, 2)), [["pane.zoom", "edit"], ["pane.close", "edit"]]);
  assert.equal(json("keys")["mod:file-editor"]["ctrl-f"], "file-editor.find");
  assert.ok(json("mods/file-editor/mod").palette.some(p => p.command === "file-editor.wrap"));
});

test("Git controls restore a zoomed pane, skip zoom for a lone pane and close only the review", () => {
  const panes = [{ ...git, zoomed: true }, terminal];
  const ui = host(panes);
  const p = view(source("git-diff/main"), { ...ui, review: {} });
  p.tab = "here";
  p.handle = { focus() {} };
  p.paneControls({});
  assert.equal(ui.controls.get("gd-zoom").tooltip, "Restore split panes");
  ui.click("gd-zoom");
  panes.pop();
  ui.controls.clear();
  p.paneControls({});
  assert.ok(!ui.controls.has("gd-zoom"));
  ui.click("gd-close-pane");
  assert.deepEqual(ui.commands.map(c => c.slice(0, 2)), [["pane.zoom", "review"], ["pane.close", "review"]]);
});
