// Only the activity bar keeps a pending launch. Never persist commands or paths in tab props.
import { appHome, checking, exec, focused, machines, panes, run, settings, spaces } from "herdr";

const owner = Symbol.for("loopy-projects.launcher");

// Check the active distro once, without exporting its dotfiles to the UI.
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
  'test -r "$rc" && printf "%s" "$rc"',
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
    cx.spawn(async () => {
      try {
        const file = appHome() + "/mods/loopy-projects/startup.bash";
        const r = await exec("/bin/sh", ["-c", probe, "loopy", file], { timeout: 3000 });
        if (r.code === 0 && r.stdout.startsWith("/") && !/[\r\n\0]/.test(r.stdout)) this.rc = r.stdout;
      } catch { /* Native launch is always available. */ }
    });
  }

  close() {
    if (globalThis[owner] === this) delete globalThis[owner];
  }
}

export function startTerminal(command, args = {}) {
  const launcher = globalThis[owner];
  if (!launcher?.rc || launcher.wsl !== settings().wsl || args.machine ||
      (args.argv && !/^(codex|claude|agy|gemini|pi)$/.test(args.argv[0]))) return run(command, args);
  const source = focused();
  const space = spaces().find(s => s.active);
  if (!space || space.machine || source?.space !== space.id || (args.space && args.space !== space.id) ||
      !machines().some(m => !m.name && m.layout === "ready")) return run(command, args);
  const argv = bashArgs(launcher.rc, args.argv);
  if (command === "pane.split") {
    return run(command, args.pane === source.pane ? { ...args, argv } : args);
  }
  const cwd = source.cwd || space.folder;
  if (command !== "tab.new" || !cwd?.startsWith("/") || launcher.pending?.until > Date.now()) return run(command, args);

  // tab.new with argv wraps even an interactive Bash in a second login shell.
  // A terminal opened beside a mod pane takes the raw argv and the exact cwd.
  const ticket = Date.now().toString(36) + Math.random().toString(36).slice(2);
  launcher.pending = { ticket, until: Date.now() + 1500, cwd, argv, space: space.id, prior: space.tabs.map(t => t.id) };
  run("tab.new", { space: space.id, mod: "loopy-projects", props: { launchTicket: ticket } });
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
