import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "./mod-view.mjs";

const file = new URL("../mods/loopy-projects/launch.js", import.meta.url);
const { formatShortcut } = functionsFrom(new URL("../mods/loopy-projects/shortcut.js", import.meta.url), {}, ["formatShortcut"]);
const rc = "/mnt/c/Program Files/Herdr/mods/loopy-projects/startup.bash";

test("WSL probe recognizes Conda and NVM independently without sourcing Bash startup", {
  skip: !existsSync("/bin/sh"),
}, t => {
  const { probe } = functionsFrom(file, {}, ["probe"]);
  const home = mkdtempSync(join(tmpdir(), "loopy-launch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = join(home, "plugin startup.bash"), bashrc = join(home, ".bashrc");
  writeFileSync(script, "");
  const check = (enabled, overrides = {}, warm = false) => {
    const result = spawnSync("/bin/sh", ["-c", probe, "loopy", script], {
      cwd: home, encoding: "utf8", timeout: 3000,
      env: { HOME: home, SHELL: "/bin/bash", PATH: "/usr/bin:/bin", ...overrides },
    });
    assert.equal(result.status, enabled ? 0 : 1, result.stderr || result.error?.message);
    assert.equal(result.stdout, enabled ? (warm ? "warm:" : "") + script : "");
  };
  const conda = "# >>> conda initialize >>>";
  const standard = 'export NVM_DIR="$HOME/.nvm"';
  const xdg = 'export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"';
  const load = '[ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh"';
  const set = contents => writeFileSync(bashrc, "echo must-not-run\n" + contents + "\n");
  check(false);
  set(conda);
  check(true);
  const cache = join(home, ".cache/loopy/wsl-bash");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const record = join(cache, "miniconda3");
  utimesSync(join(home, ".bashrc"), 500, 500);
  writeFileSync(join(cache, "nvm-default-login"), "v2-hash keep-v20.1.0\n");
  writeFileSync(record, "v1-old base\n");
  check(true);
  writeFileSync(record, "v2-hash base\n");
  check(true, {}, true);
  check(true, { XDG_CACHE_HOME: join(home, "other") });
  utimesSync(record, 100, 100);
  check(true);
  symlinkSync(join(cache, "nvm-default-login"), join(cache, "nvm-default"));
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

const defaults = [
  { section: "global", keys: "ctrl-shift-t", action: "tab.new" },
  { section: "global", keys: "ctrl-shift-o", action: "pane.split:right" },
  { section: "global", keys: "ctrl-shift-e", action: "pane.split:down" },
];

async function host(wsl = "Ubuntu", path = rc, keymap = defaults, layout = "loopy", warm = true) {
  const config = { wsl };
  const space = { id: "local", active: true, tabs: [{ id: "old", active: true }] };
  const source = { tab: "old", space: "local", pane: "p1", terminal: "t1", cwd: "/tmp/a b$()" };
  const list = [{ pane: "p1", tab: "old", terminal: "t1" }];
  const commands = [], tasks = [];
  const cx = { spawn: f => tasks.push(f(cx)), notify() {}, sleep: async ms => {
    state.now += ms;
    state.onSleep?.(ms);
  } };
  const state = { config, space, source, list, commands, cx, probes: 0, failed: 0, bindings: [], warm, now: 10000 };
  state.render = async () => { if (state.owner.recheck) state.owner.detect(cx, true); await Promise.all(tasks); };
  cx.bind_keys = list => state.bindings.push(...list.map(key => ({ ...key })));
  const api = {
    Date: { now: () => state.now },
    shared: key => key === "layout" ? layout : null, keys: () => keymap, formatShortcut,
    spaces: () => [space], focused: () => source, panes: () => list,
    settings: () => config, checking: () => false, machines: () => [{ name: null, layout: "ready" }],
    appHome: () => "C:\\Program Files\\Herdr", exec: async () => {
      state.probes++;
      if (state.rejectProbe) throw new Error("WSL busy");
      return { code: path ? 0 : 1, stdout: state.warm ? "warm:" + path : path };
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

test("Files supplies an explicit folder on both the accelerated and native terminal paths", async () => {
  const folder = "/home/项目/a b; $(date)";
  const h = await host();
  h.owner.openFolder("local", folder);
  const ticket = h.addTab();
  h.afterOpen = () => h.list.push({ tab: "new", pane: "real", terminal: "t2" });
  await h.show(ticket);
  assert.equal(h.failed, 0);
  assert.deepEqual(h.commands[0][1].props, { launchTicket: ticket });
  assert.deepEqual(h.commands[1], ["terminal.open", {
    place: "right", folder, argv: ["/bin/bash", "--noprofile", "--rcfile", rc, "-i"],
  }]);
  const native = await host("Ubuntu", "");
  native.owner.openFolder("local", folder);
  assert.deepEqual(native.commands, [["tab.new", { space: "local", folder }]]);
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

test("only the stock terminal shortcuts in a compatible Loopy WSL layout are bound", async () => {
  const h = await host();
  assert.deepEqual(h.bindings, defaults.slice(1).map(({ keys }, i) => ({
    keystroke: keys, context: "layout == loopy > Terminal",
    action: "loopy-projects." + ["split-right", "split-down"][i],
  })));
  for (const other of [await host(null), await host("Ubuntu", ""), await host("Ubuntu", rc, defaults, "main")]) {
    assert.deepEqual(other.bindings, []);
  }
  for (const conflict of [
    { section: "terminal", keys: "ctrl-shift-o", action: "terminal" },
    { section: "layout:loopy", keys: "shift-ctrl-o", action: "file-editor.close" },
    { section: "global", keys: "ctrl-O ctrl-y", action: "picker.show" },
  ]) {
    const custom = await host("Ubuntu", rc, [...defaults, conflict]);
    assert.deepEqual(custom.bindings, h.bindings.slice(1));
  }
  assert.deepEqual((await host("Ubuntu", rc, [
    { ...defaults[1], action: "my.launcher" }, { ...defaults[2], keys: "ctrl-alt-p" },
  ])).bindings, []);
});

test("keyboard launches use the existing private Bash and leave the split target implicit", async () => {
  const h = await host();
  h.owner.shortcut("unrelated");
  h.owner.shortcut("new-terminal"); // Native tab handling must keep its original focus behavior.
  h.owner.shortcut("split-right");
  h.owner.shortcut("split-down");
  const argv = ["/bin/bash", "--noprofile", "--rcfile", rc, "-i"];
  assert.deepEqual(h.commands, [
    ["pane.split", { direction: "right", argv }], ["pane.split", { direction: "down", argv }],
  ]);
});

test("a cold cache keeps native entries intact until a normal menu launch verifies the shell", async () => {
  const cold = () => host("Ubuntu", rc, defaults, "loopy", false);
  const h = await cold();
  const args = { pane: "p1", direction: "right" };
  assert.equal(h.bindings.length, 0);
  h.owner.split(args);
  h.owner.shortcut("split-down");
  assert.deepEqual(h.commands, [["pane.split", args], ["pane.split", { direction: "down" }]]);
  assert.equal(h.owner.recheck, false);
  h.start("pane.split", args);
  h.start("pane.split", args);
  assert.equal(h.owner.recheck, true);
  h.warm = true;
  await h.render();
  assert.equal(h.bindings.length, 2);
  h.owner.split(args);
  assert.equal(h.commands.at(-1)[1].argv[3], rc);
  assert.equal(h.owner.recheck, false);
  const closed = await cold();
  closed.start("tab.new", { space: "local" });
  closed.owner.close();
  await closed.render();
  assert.equal(closed.probes, 1);
  const unsupported = await cold();
  unsupported.start("pane.split", args);
  await unsupported.render();
  unsupported.start("pane.split", args);
  assert.equal(unsupported.owner.recheck, false);
  assert.equal(unsupported.bindings.length, 0);
});

test("native target and arguments survive remote sessions, distribution changes and nonterminal focus", async () => {
  for (const change of [h => h.space.machine = "ssh", h => h.config.wsl = "Debian",
    h => h.source.terminal = null, h => h.source.pane = null, h => h.source.shown = "t7"]) {
    const h = await host();
    change(h);
    h.owner.shortcut("split-right");
    h.owner.split({ pane: "p1", direction: "down" });
    assert.deepEqual(h.commands, [["pane.split", { direction: "right" }], ["pane.split", { pane: "p1", direction: "down" }]]);
  }
  const h = await host();
  h.owner.split({ pane: "p1", direction: "right" });
  h.owner.split({ pane: "p2", direction: "down" });
  assert.equal(h.commands[0][1].argv[3], rc);
  assert.deepEqual(h.commands[1], ["pane.split", { pane: "p2", direction: "down" }]);
});

test("slow WSL verification catches up without another launch or binding twice", async () => {
  const h = await host("Ubuntu", rc, defaults, "loopy", false);
  const args = { pane: "p1", direction: "right" };
  h.start("tab.new");
  const sleeps = [];
  h.cx.sleep = async ms => {
    if (!ms) return;
    sleeps.push(ms);
    h.owner.split(args);
    assert.deepEqual(h.commands.at(-1), ["pane.split", args]);
    if (sleeps.length === 2) h.warm = true;
  };
  await h.render();
  assert.equal(sleeps.length, 2);
  assert.equal(sleeps[0], 950);
  assert.equal(h.probes, 3);
  assert.equal(h.bindings.length, 2);
  h.owner.split(args);
  h.owner.shortcut("split-down");
  for (const [, { argv }] of h.commands.slice(-2)) assert.equal(argv[3], rc);
  await h.render();
  assert.equal(h.probes, 3);
  assert.equal(h.bindings.length, 2);
});

test("cold or failed WSL probes stop on idle and resume after a later ordinary launch", async () => {
  for (const reject of [false, true]) {
    const h = await host("Ubuntu", rc, defaults, "loopy", false);
    const args = { direction: "down" };
    h.rejectProbe = reject;
    h.start("pane.split", args);
    await h.render();
    const after = h.probes;
    assert.ok(after >= 2 && after <= 3);
    assert.deepEqual(h.bindings, []);
    for (let i = 0; i < 10; i++) {
      h.now += 1000;
      await h.render();
    }
    assert.equal(h.probes, after);
    h.rejectProbe = false;
    h.warm = true;
    h.start("tab.new");
    await h.render();
    assert.equal(h.probes, after + 1);
    assert.equal(h.bindings.length, 2);
  }
});

test("a distribution change during the deferred probe keeps the split native", async () => {
  const h = await host("Ubuntu", rc, defaults, "loopy", false);
  h.start("tab.new");
  h.onSleep = () => {
    if (h.probes === 2) {
      h.config.wsl = "Debian";
      h.warm = true;
    }
  };
  await h.render();
  assert.equal(h.config.wsl, "Debian");
  assert.equal(h.probes, 2);
  assert.equal(h.bindings.length, 0);
  h.owner.split({ direction: "right" });
  assert.deepEqual(h.commands.at(-1), ["pane.split", { direction: "right" }]);
});
