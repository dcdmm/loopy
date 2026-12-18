import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "./mod-view.mjs";

const file = new URL("../mods/loopy-projects/launch.js", import.meta.url);
const rc = "/mnt/c/Program Files/Herdr/mods/loopy-projects/startup.bash";

test("WSL probe recognizes Conda and NVM independently without sourcing Bash startup", {
  skip: !existsSync("/bin/sh"),
}, t => {
  const { probe } = functionsFrom(file, {}, ["probe"]);
  const home = mkdtempSync(join(tmpdir(), "loopy-launch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = join(home, "plugin startup.bash"), bashrc = join(home, ".bashrc");
  writeFileSync(script, "");
  const check = (enabled, overrides = {}) => {
    const result = spawnSync("/bin/sh", ["-c", probe, "loopy", script], {
      cwd: home, encoding: "utf8", timeout: 3000,
      env: { HOME: home, SHELL: "/bin/bash", PATH: "/usr/bin:/bin", ...overrides },
    });
    assert.equal(result.status, enabled ? 0 : 1, result.stderr || result.error?.message);
    assert.equal(result.stdout, enabled ? script : "");
  };
  const conda = "# >>> conda initialize >>>";
  const standard = 'export NVM_DIR="$HOME/.nvm"';
  const xdg = 'export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"';
  const load = '[ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh"';
  const set = contents => writeFileSync(bashrc, "echo must-not-run\n" + contents + "\n");
  check(false);
  set(conda);
  check(true);
  for (const declaration of [standard, xdg]) {
    for (const line of [load, load.replace("\\.", ".")]) {
      set(declaration + "\n" + line);
      check(true);
      set(declaration + "\n" + line + "  # This loads nvm");
      check(true, { SHELL: "/usr/bin/bash", XDG_CONFIG_HOME: join(home, "config") });
    }
  }
  set([conda, standard, load].join("\n"));
  check(true);
  check(false, { SHELL: "/bin/zsh" });
  const config = join(home, "custom");
  mkdirSync(join(config, "herdr-core"), { recursive: true });
  writeFileSync(join(config, "herdr-core", "config.toml"), 'shell = ["nu"]');
  check(false, { XDG_CONFIG_HOME: config });
  for (const contents of ["", standard, load, "# " + standard + "\n" + load,
    standard + "\n# " + load, standard + "\n" + load + "; echo custom",
    'export NVM_DIR="/custom"\n' + load]) {
    set(contents);
    check(false);
  }
  writeFileSync(join(home, "linked"), conda + "\n");
  rmSync(bashrc);
  symlinkSync("linked", bashrc);
  check(false);
});

async function host(wsl = "Ubuntu", path = rc) {
  const config = { wsl };
  const space = { id: "local", active: true, tabs: [{ id: "old", active: true }] };
  const source = { tab: "old", space: "local", pane: "p1", cwd: "/tmp/a b$()" };
  const list = [{ pane: "p1", tab: "old", terminal: "t1" }];
  const commands = [], tasks = [];
  const cx = { spawn: f => tasks.push(f(cx)), notify() {}, sleep: async () => {} };
  const state = { config, space, source, list, commands, cx, probes: 0, failed: 0 };
  const api = {
    spaces: () => [space], focused: () => source, panes: () => list,
    settings: () => config, checking: () => false, machines: () => [{ name: null, layout: "ready" }],
    appHome: () => "C:\\Program Files\\Herdr", exec: async () => {
      state.probes++;
      return { code: path ? 0 : 1, stdout: path };
    },
    run: (key, args) => {
      commands.push([key, JSON.parse(JSON.stringify(args))]);
      if (key === "terminal.open") state.afterOpen?.();
    },
  };
  const { Launcher, startTerminal, launchTab } = functionsFrom(file, api, ["Launcher", "startTerminal", "launchTab"]);
  state.owner = new Launcher(cx);
  state.start = startTerminal;
  state.show = async ticket => {
    launchTab(ticket, cx, () => state.failed++);
    await Promise.all(tasks);
  };
  state.addTab = () => {
    space.tabs[0].active = false;
    space.tabs.push({ id: "new", active: true });
    list.push({ pane: "stub", tab: "new", mod: "loopy-projects", focused: true });
    return commands[0][1].props.launchTicket;
  };
  await Promise.all(tasks);
  return state;
}

test("Windows, missing script, other machines and custom commands use Herdr unchanged", async () => {
  const native = await host(null);
  native.start("tab.new");
  assert.equal(native.probes, 0);
  assert.deepEqual(native.commands, [["tab.new", {}]]);
  for (const h of [await host("Ubuntu", ""), await host("Ubuntu", "/bad\npath"), await host()]) {
    if (h.owner.rc) h.space.machine = "remote";
    h.start("tab.new", { argv: ["codex"] });
    assert.deepEqual(h.commands, [["tab.new", { argv: ["codex"] }]]);
  }
  const h = await host();
  for (const args of [{ argv: ["my-shell"] }, { space: "elsewhere" }, { machine: "server" }]) {
    h.start("tab.new", args);
    assert.deepEqual(h.commands.at(-1), ["tab.new", args]);
  }
  h.owner.close();
  h.start("tab.new");
  assert.deepEqual(h.commands.at(-1), ["tab.new", {}]);
});

test("WSL interactive tab uses raw Bash in the original cwd and closes only the placeholder", async () => {
  const h = await host();
  h.start("tab.new");
  const ticket = h.addTab();
  assert.deepEqual(h.commands[0], ["tab.new", { space: "local", mod: "loopy-projects", props: { launchTicket: ticket } }]);
  h.afterOpen = () => h.list.push({ tab: "new", pane: "real", terminal: "t2" });
  await h.show(ticket);
  assert.equal(h.failed, 0);
  assert.deepEqual(h.commands.slice(1), [
    ["terminal.open", { place: "right", folder: h.source.cwd, argv: ["/bin/bash", "--noprofile", "--rcfile", rc, "-i"] }],
    ["pane.close", { pane: "stub" }],
  ]);
  await h.show(ticket);
  assert.equal(h.commands.length, 3);
});

test("agent args remain literal, never reach tab props, and a missing terminal never closes the tab", async () => {
  const h = await host();
  const argv = ["codex", "--no-daemon", "a b; $(echo hi)"];
  h.start("tab.new", { argv });
  const ticket = h.addTab();
  assert.deepEqual(Object.keys(h.commands[0][1].props), ["launchTicket"]);
  await h.show(ticket);
  assert.equal(h.failed, 1);
  assert.deepEqual(h.commands.map(c => c[0]), ["tab.new", "terminal.open"]);
  const shell = h.commands[1][1].argv;
  assert.deepEqual(shell.slice(0, 3), ["/bin/bash", "--noprofile", "-lic"]);
  assert.deepEqual(shell.slice(4), ["/bin/bash", rc, ...argv]);
  assert.ok(!shell[3].includes(argv.at(-1)));
  assert.ok(shell[3].includes('"$@"; exec "$0" -li'));
});

test("a stale or unfocused tab cannot launch a command or steal focus", async () => {
  for (const change of [h => h.config.wsl = "Another", h => h.space.active = false,
    h => h.list.at(-1).focused = false, h => h.list.at(-1).mod = "editor", h => h.owner.close()]) {
    const h = await host();
    h.start("tab.new", { argv: ["codex"] });
    const ticket = h.addTab();
    change(h);
    await h.show(ticket);
    assert.equal(h.commands.length, 1);
    assert.equal(h.failed, 1);
  }
});

test("a split only gets the private Bash args for its own local pane", async () => {
  const h = await host();
  h.start("pane.split", { direction: "right", pane: "p1" });
  assert.deepEqual(h.commands[0][1].argv, ["/bin/bash", "--noprofile", "--rcfile", rc, "-i"]);
  h.start("pane.split", { direction: "down", pane: "other" });
  assert.deepEqual(h.commands[1], ["pane.split", { direction: "down", pane: "other" }]);
  assert.equal(h.probes, 1);
});
