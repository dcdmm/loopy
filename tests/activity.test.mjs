import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL("../mods/" + name + ".js", import.meta.url);

function fixture() {
  const layout = JSON.parse(readFileSync(new URL("../layouts/loopy.json", import.meta.url)));
  const [, side, work] = layout.children;
  const body = side.children.find(n => n.type === "stack");
  const search = work.children.find(n => n.id === "search-keys").content.props.show;
  const saved = new Map(), shared = new Map(), nodes = new Map(), log = [], agents = [];
  const space = { id: "one", active: true }, settings = { wsl: "Ubuntu-22.04" };
  function element() {
    const node = { children: [] };
    const el = new Proxy(node, { get: (target, method) => (...args) => {
      const [value] = args;
      if (method === "when" && value) args[1](el);
      if (method === "id") nodes.set(value, node);
      if (method === "child") node.children.push(value);
      else if (method === "children") node.children.push(...value);
      else if (method === "on_mouse_down") node[value] = args[1];
      else if (method !== "when") node[method] = value;
      return el;
    } });
    return el;
  }
  const host = {
    layout: () => layout, checking: () => false, spaces: () => [space], agents: () => agents,
    settings: () => settings, window: () => ({ platform: "windows" }), updates: () => ({ app: {} }),
    shared: key => shared.get(key), setShared: (key, val) => shared.set(key, val),
    openOverlay(options) { log.push([options.mod, options.kind, options.props.exclude]); },
    localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
    run(name, args) {
      log.push(name);
      if (name === "layout.select") {
        assert.equal(args.stack, body.id);
        assert.ok(body.children.some(n => n.id === args.child));
        body.active = args.child;
      }
      if (name === "layout.show" || name === "layout.hide") {
        assert.equal(args.id, side.id);
        side.hidden = name === "layout.hide";
      }
      if (name === "project-search.open") searchKeys.summon(search);
    },
    icon: name => name, svg: element, h_flex: element, v_flex: element, div: element,
    nextCommand: () => new Promise(() => {}),
  };
  const searchKeys = view(source("project-search/main"), host);
  const api = functionsFrom(source("loopy-projects/activity"), host, ["ActivityBar", "listenForActions", "takeAction"]);
  let rail = new api.ActivityBar();
  const paint = () => { nodes.clear(); rail.render({}); };
  paint();
  return {
    ...api, host, side, body, saved, agents, space, settings, nodes, log, paint,
    click(name) { nodes.get("activity-" + name).on_click(); paint(); },
    restart() { rail = new api.ActivityBar(); paint(); },
  };
}

test("the only gear opens editable Files settings on first click and native settings on right click", () => {
  const f = fixture();
  for (const machine of [null, "build"]) {
    f.space.machine = machine;
    f.paint();
    assert.deepEqual([...f.nodes.keys()], [
      "activity-bar", "activity-projects", "activity-sessions", "activity-files", "activity-search", "activity-git", "activity-settings",
    ]);
    f.click("settings");
    f.nodes.get("activity-settings").right({}, { stop_propagation() {} });
  }
  assert.deepEqual(f.log, [["file-explorer", "dialog", true], "app.settings", ["file-explorer", "dialog", true], "app.settings"]);
});

test("Sessions has its own stack child, independent of Projects and file search", () => {
  const f = fixture();
  assert.equal(f.body.children.find(n => n.id === "sessions").content.mod, "loopy-sessions");
  f.click("sessions");
  assert.equal(f.body.active, "sessions");
  f.click("sessions");
  assert.ok(f.side.hidden);
  f.click("projects");
  assert.equal(f.body.active, "projects");
  assert.equal(f.side.hidden, false);
});

test("the active tool collapses just the shared sidebar and opens it again at the saved width", () => {
  const f = fixture();
  assert.deepEqual(f.log, []);
  f.side.size.px = 351;
  f.click("files");
  assert.equal(f.body.active, "files");
  f.click("files");
  assert.equal(f.side.hidden, true);
  assert.equal(f.body.active, "files");
  f.click("search");
  assert.equal(f.body.active, "search");
  assert.equal(f.side.hidden, false);
  assert.ok(f.host.shared("project-search.ask").at);
  f.click("search");
  f.click("git");
  assert.equal(f.side.hidden, false);
  assert.equal(f.body.active, "git");
  f.click("projects");
  assert.equal(f.body.active, "projects");
  assert.equal(f.side.size.px, 351);
  assert.ok(!f.log.includes("layout.resize"));
});

test("the terminal strip fits wide and compact windows with no extra sidebar controls", () => {
  const { host, nodes, side, space } = fixture();
  const { div } = host;
  space.tabs = [{ id: "one", active: true, name: "Terminal" }];
  const tabs = view(source("git-diff/tabs"), {
    ...host, ...functionsFrom(source("git-diff/sidebar"), {}, ["findNode", "titleInset"]),
    props: () => ({ tabs: true }), checking: () => true, settings: () => ({ zoom: 1 }),
    theme: () => ({}), window: () => ({ platform: "windows", buttons: true }),
    panes: () => [], paneFrame: () => "main", terminalColors: () => ({}),
    PathBuilder: { fill: div }, svg: div, ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
  });
  const cx = { timer: { after() {} } };
  tabs.init({}, cx);
  for (const width of [800, 220]) {
    for (const hidden of [false, true]) {
      side.hidden = hidden;
      nodes.clear();
      tabs.rowWidth = width;
      tabs.render(cx);
      assert.equal(nodes.get("tab-one").h, 35);
      assert.equal(nodes.get("maximize").size, width === 800 ? 28 : 20);
      assert.equal(nodes.get("tab-one").max_w, width === 800 ? 615 : 116);
      assert.ok(nodes.has("tab-new"));
      assert.ok(!nodes.has("restore-sidebar"));
    }
  }
});

test("sidebar selection and collapse follow each space, external navigation and restart", () => {
  const f = fixture();
  f.click("git");
  f.space.id = "two";
  f.paint();
  assert.equal(f.body.active, "projects");
  f.click("files");
  f.click("files");
  f.space.id = "one";
  f.paint();
  assert.equal(f.body.active, "git");
  assert.equal(f.side.hidden, false);
  f.space.id = "two";
  f.paint();
  assert.equal(f.body.active, "files");
  assert.equal(f.side.hidden, true);
  f.host.run("layout.select", { stack: "panel-body", child: "search" });
  f.host.run("layout.show", { id: "sidebar" });
  f.paint();
  f.body.active = "projects";
  f.restart();
  assert.equal(f.body.active, "search");
  f.settings.wsl = null;
  f.paint();
  assert.equal(f.body.active, "projects");
  f.settings.wsl = "Ubuntu-22.04";
  f.paint();
  assert.equal(f.body.active, "search");
  const count = f.log.length;
  f.paint();
  assert.equal(f.log.length, count);
});

test("the waiting badge is live even when Projects is closed, with no navigation or polling", () => {
  const f = fixture();
  f.click("projects");
  const count = f.log.length;
  f.agents.push({ status: "working" }, { status: "blocked" });
  f.paint();
  assert.match(f.nodes.get("activity-projects").tooltip, /1 waiting/);
  f.agents[1].status = "done";
  f.paint();
  assert.doesNotMatch(f.nodes.get("activity-projects").tooltip, /waiting/);
  assert.equal(f.side.hidden, true);
  assert.equal(f.log.length, count);
});

test("palette actions open Projects from other tools and are consumed only once", async () => {
  const f = fixture(), actions = [], ready = [];
  f.click("files");
  f.host.nextCommand = () => new Promise(resolve => ready.push(resolve));
  const cx = { spawn: fn => { fn(); }, timer: { after: (_ms, fn) => fn(cx) } };
  f.listenForActions(cx);
  ready.shift()("icon");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.body.active, "projects");
  f.takeAction(cx, cmd => actions.push(cmd));
  f.takeAction(cx, cmd => actions.push(cmd));
  assert.deepEqual(actions, ["icon"]);
});
