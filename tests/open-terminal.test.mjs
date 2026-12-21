import test from "node:test";
import assert from "node:assert/strict";
import { functionsFrom } from "./mod-view.mjs";

const source = new URL("../mods/file-explorer/open-terminal.js", import.meta.url);

function host(machine = null, launcher) {
  const commands = [], notices = [];
  const space = { id: "project", machine, active: true, tabs: [{ id: "tab", active: true }] };
  const { openTerminal } = functionsFrom(source, {
    [Symbol.for("loopy-projects.launcher")]: launcher,
    spaces: () => [space],
    run: (name, args) => commands.push([name, { ...args }]),
    notify: n => notices.push(n),
  }, ["openTerminal"]);
  return { space, commands, notices, openTerminal };
}

test("Files opens a native terminal in the exact folder without sending keystrokes or shell commands", () => {
  const h = host();
  for (const folder of ["C:/", "D:\\src\\A & B", "/home/张三/it's $(date); $x", "/"]) {
    h.openTerminal(folder, null, "tab");
    assert.deepEqual(h.commands.splice(0), [["tab.new", { space: "project", folder }]]);
  }
  assert.equal(h.notices.length, 0);
});

test("only a local Files menu can use Loopy's active WSL launcher", () => {
  const calls = [];
  const launcher = { active: () => true, openFolder: (...args) => calls.push(args) };
  const local = host(null, launcher), remote = host("build", launcher);
  local.openTerminal("/mnt/c/src", null, "tab");
  remote.openTerminal("/build/src", "build", "tab");
  assert.deepEqual(calls, [["project", "/mnt/c/src"]]);
  assert.deepEqual(local.commands, []);
  assert.deepEqual(remote.commands, [["tab.new", { space: "project", folder: "/build/src" }]]);
  launcher.active = () => false;
  local.openTerminal("/home", null, "tab");
  assert.deepEqual(local.commands, [["tab.new", { space: "project", folder: "/home" }]]);
});

test("a stale Files menu or a terminal block from a different machine cannot launch into the wrong project", () => {
  const h = host();
  h.openTerminal("/work", "remote", "tab");
  h.openTerminal("/work", null, "old");
  for (const folder of [null, "", "C:relative", "folder", "/bad\0name"]) h.openTerminal(folder, null, "tab");
  h.space.active = false;
  h.openTerminal("/work", null, "tab");
  assert.equal(h.notices.length, 8);
  assert.deepEqual(h.commands, []);
});

test("the menu passes the exact directory and original tab for each target", () => {
  const calls = [];
  const load = (name, host, names) => functionsFrom(new URL(name, source), host, names);
  const ops = load("ops.js", {}, ["under", "parent", "base"]);
  Object.assign(ops, { canShare: () => false, canTrash: () => false });
  const { rows } = load("menu.js", {
    external: { choices: () => [] }, ops, openTerminal: (...args) => calls.push(args),
  }, ["rows"]);
  const menu = { tab: "tab", root: "/repo/sub", project: "/repo", on: "server" };
  const terminal = target => rows({ ...menu, ...target }).find(r => r.icon === "terminal");
  for (const [target, path] of [
    [{}, "/repo/sub"], [{ path: "f" }, "/repo/sub"], [{ path: "src/lib/a" }, "/repo/sub/src/lib"],
    [{ path: "src/lib", dir: true }, "/repo/sub/src/lib"],
    [{ root: "C:/", path: "a" }, "C:/"], [{ root: "/", path: "tmp", dir: true }, "/tmp"],
  ]) {
    terminal(target).act();
    assert.deepEqual(calls.pop(), [path, "server", "tab"]);
  }
  assert.equal(terminal({ paths: ["one", "two"] }), undefined);
  assert.equal(terminal({ tab: null }), undefined);
});
