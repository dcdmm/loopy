// Only the activity bar keeps a pending launch. Never persist commands or paths in tab props.
import { appHome, checking, exec, focused, keys, machines, panes, run, settings, shared, spaces } from "herdr";
import { formatShortcut } from "./shortcut.js";

const owner = Symbol.for("loopy-projects.launcher");

// Only shadow stock splits while a terminal in Loopy has the keyboard.
// Keep Ctrl+Shift+T native: a temporary mod tab can swallow early input.
// Herdr discards these runtime bindings when keys.json is edited.
function bindShortcuts(cx) {
  const bindings = keys().filter(k => k.keys && ["global", "terminal", "layout:loopy"].includes(k.section))
    .map(k => ({ ...k, stroke: formatShortcut(k.keys.trim().split(/\s+/)[0], false) }));
  const list = [];
  for (const [keystroke, direction] of [["ctrl-shift-o", "right"], ["ctrl-shift-e", "down"]]) {
    // Also respect a multi-stroke prefix, Ctrl-O and reordered modifiers.
    const stroke = formatShortcut(keystroke, false);
    const matches = bindings.filter(k => k.stroke === stroke);
    const [key] = matches;
    if (matches.length === 1 && key.section === "global" && key.keys === keystroke && key.action === "pane.split:" + direction) {
      list.push({ keystroke, context: "layout == loopy > Terminal", action: "loopy-projects.split-" + direction });
    }
  }
  if (list.length) cx.bind_keys(list);
}

// Check the active distro without exporting its dotfiles to the UI.
// Leave custom shells and machines without the standard installers alone.
const nvmHome = 'export NVM_DIR="$HOME/.nvm"';
const nvmXdg = 'export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"';
const probe = [
  'case "$SHELL" in /bin/bash|/usr/bin/bash) ;; *) exit 1;; esac',
  'test ! -e "${XDG_CONFIG_HOME:-$HOME/.config}/herdr-core/config.toml" || exit 1',
  'test -f "$HOME/.bashrc" && test ! -L "$HOME/.bashrc" || exit 1',
  // Only look for a load command directly after a known NVM declaration.
  '/usr/bin/grep -Fqx "# >>> conda initialize >>>" "$HOME/.bashrc" ||',
  `  /usr/bin/grep -Fx -A 1 -e '${nvmHome}' -e '${nvmXdg}' "$HOME/.bashrc" |`,
  String.raw`  /usr/bin/grep -Eq '^\[ -s "\$NVM_DIR/nvm\.sh" \] && \\?\. "\$NVM_DIR/nvm\.sh"([[:blank:]]+#.*)?[[:blank:]]*$' || exit 1`,
  'case "$1" in /*) rc=$1;; *) rc=$(/usr/bin/wslpath -u "$1") || exit 1;; esac',
  'test -r "$rc" || exit 1',
  // A hint only. startup.bash still checks the full fingerprint for each tool.
  // Don't charge the first validation to a formerly native shortcut or button.
  'dir=${XDG_CACHE_HOME:-"$HOME/.cache"}/loopy/wsl-bash',
  'if test -d "$dir" && test ! -L "$dir" && test -w "$dir"; then',
  '  for name in anaconda3 miniconda3 miniforge3 mambaforge nvm-default nvm-inherited; do',
  '    file=$dir/$name',
  '    test -f "$file" && test ! -L "$file" && test -r "$file" && test "$file" -nt "$HOME/.bashrc" || continue',
  '    read -r stamp choice < "$file" || continue',
  '    case "$stamp" in v2-*) printf "warm:"; break;; esac',
  '  done',
  'fi',
  'printf "%s" "$rc"',
].join("\n");

// Pass the agent arguments as separate argv entries, just like Herdr's
// login launcher. Keep an ordinary login shell when the agent exits.
export function bashArgs(rc, argv) {
  if (!argv?.length) return ["/bin/bash", "--noprofile", "--rcfile", rc, "-i"];
  const start = '__loopy_rc=$1; shift; builtin source "$__loopy_rc"; unset __loopy_rc; "$@"; exec "$0" -li';
  return ["/bin/bash", "--noprofile", "-lic", start, "/bin/bash", rc, ...argv];
}

export class Launcher {
  constructor(cx) {
    this.wsl = settings().wsl;
    if (!this.wsl || checking()) return;
    globalThis[owner] = this;
    this.detect(cx);
  }

  active() {
    return globalThis[owner] === this && this.wsl === settings().wsl && shared("layout") === "loopy";
  }

  detect(cx, retry = false) {
    this.recheck = false;
    cx.spawn(async task => {
      try {
        const file = appHome() + "/mods/loopy-projects/startup.bash";
        // The first Conda/NVM validation can outlast the usual 950 ms. Give
        // that launch one extra chance, then stop until another menu launch.
        for (const delay of retry ? [950, 1900] : [0]) {
          if (delay) {
            await task.sleep(delay);
            if (!this.active()) return;
          }
          const r = await exec("/bin/sh", ["-c", probe, "loopy", file], { timeout: 3000 });
          if (r.code !== 0 || !/^(warm:)?\//.test(r.stdout) || /[\r\n\0]/.test(r.stdout)) return;
          this.rc = r.stdout.replace(/^warm:/, "");
          if (!r.stdout.startsWith("warm:")) continue;
          // Resume under the activity bar's own mod before installing key bindings.
          await task.sleep(0);
          if (!this.active()) return;
          this.ready = true;
          bindShortcuts(task);
          return;
        }
      } catch { /* Native launch is always available. */ }
      finally {
        this.cold = Boolean(this.rc && !this.ready);
        if (retry && this.cold) this.retryAfter = Date.now() + 3000;
      }
    });
  }

  // Only the next activity-bar render starts the retry. A timer owned by the
  // launch popup would be cancelled when that popup closes.
  afterLaunch() {
    if (!this.cold || Date.now() < this.retryAfter) return;
    this.cold = false;
    this.recheck = true;
  }

  split(args) {
    if (!this.ready || !this.active()) return run("pane.split", args);
    return startTerminal("pane.split", args, true);
  }

  openFolder(space, folder) {
    return startTerminal("tab.new", { space, folder });
  }

  shortcut(command) {
    if (globalThis[owner] !== this) return;
    if (command === "split-right" || command === "split-down") {
      this.split({ direction: command === "split-right" ? "right" : "down" });
    }
  }

  close() {
    if (globalThis[owner] === this) delete globalThis[owner];
  }
}

export function startTerminal(command, args = {}, nativeEntry = false) {
  const launcher = globalThis[owner];
  if (!launcher?.rc || launcher.wsl !== settings().wsl || args.machine ||
      (args.argv && !/^(codex|claude|agy|gemini|pi)$/.test(args.argv[0]))) return run(command, args);
  const source = focused();
  const space = spaces().find(s => s.active);
  if (!space || space.machine || source?.space !== space.id || (args.space && args.space !== space.id) ||
      !machines().some(m => !m.name && m.layout === "ready")) return run(command, args);
  const argv = bashArgs(launcher.rc, args.argv);
  if (command === "pane.split") {
    // Keep native targeting on blocks, previews, mod panes and inactive headers.
    if (nativeEntry && (!source.pane || !source.terminal || source.shown)) return run(command, args);
    if (args.pane && args.pane !== source.pane) return run(command, args);
    run(command, { ...args, argv });
    launcher.afterLaunch();
    return;
  }
  const cwd = args.folder ?? (source.cwd || space.folder);
  if (command !== "tab.new" || !cwd?.startsWith("/") || launcher.pending?.until > Date.now()) return run(command, args);

  // tab.new with argv wraps even an interactive Bash in a second login shell.
  // A terminal opened beside a mod pane takes the raw argv and the exact cwd.
  const ticket = Date.now().toString(36) + Math.random().toString(36).slice(2);
  launcher.pending = { ticket, until: Date.now() + 1500, cwd, argv, space: space.id, prior: space.tabs.map(t => t.id) };
  run("tab.new", { space: space.id, mod: "loopy-projects", props: { launchTicket: ticket } });
  if (!args.argv?.length) launcher.afterLaunch();
}

// Never run a restored tab, restore focus, retry a launch, or close a terminal.
// init can see the preceding frame, so wait until this new tab is visible.
export function launchTab(ticket, cx, failed) {
  if (checking()) return;
  cx.spawn(async task => {
    const launcher = globalThis[owner];
    const job = launcher?.pending;
    const abort = () => {
      if (job && launcher.pending === job) launcher.pending = null;
      failed();
      task.notify();
    };
    if (!job || job.ticket !== ticket) { failed(); task.notify(); return; }
    for (let i = 0; i < 20; i++) {
      await task.sleep(i ? 12 : 0);
      if (globalThis[owner] !== launcher || launcher.pending !== job || launcher.wsl !== settings().wsl ||
          Date.now() > job.until) return abort();
      const space = spaces().find(s => s.active);
      if (space?.id !== job.space || space.machine) return abort();
      const tab = space.tabs.find(t => t.active);
      if (!tab || job.prior.includes(tab.id)) continue;
      const group = panes().filter(p => p.tab === tab.id);
      if (group.length !== 1 || group[0].mod !== "loopy-projects" || !group[0].focused) return abort();
      launcher.pending = null;
      run("terminal.open", { place: "right", folder: job.cwd, argv: job.argv });
      for (let j = 0; j < 50; j++) {
        await task.sleep(j ? 16 : 0);
        const current = panes().filter(p => p.tab === tab.id);
        if (!current.some(p => p.pane === group[0].pane && p.mod === "loopy-projects")) return;
        if (current.some(p => p.terminal)) {
          run("pane.close", { pane: group[0].pane });
          return;
        }
      }
      return abort();
    }
    abort();
  });
}
