import { agents as reportedAgents, appHome, exec, focused, layout, panes, run, settings, spaces, terminals, window } from "herdr";
import { randomUUID } from "crypto";
import * as fs from "fs/promises";

export const agents = {
  codex: { label: "Codex", icon: "codex" },
  claude: { label: "Claude Code", icon: "claude" },
  agy: { label: "Antigravity", icon: "antigravity" },
  pi: { label: "Pi", icon: "pi" },
};

export function environment() {
  const wsl = settings()?.wsl || null;
  return { wsl, windows: !wsl && window()?.platform === "windows" };
}

export function location() {
  const side = layout()?.children?.find(n => n.id === "sidebar");
  const content = side?.children?.find(n => n.id === "sidebar-content") ?? side;
  if (!side || side.hidden || content.children?.find(n => n.id === "panel-body")?.active !== "sessions") return null;
  const space = spaces().find(s => s.active);
  const focus = focused();
  if (space?.machine || focus?.terminal?.includes("/")) return { remote: true, key: "remote" };
  const all = panes(), tabs = new Set(space?.tabs.map(t => t.id));
  const here = all.find(p => p.pane === focus?.pane && tabs.has(p.tab));
  const cwd = here?.cwd || (focus?.space === space?.id && focus?.cwd) ||
    all.find(p => p.terminal && p.cwd && p.tab === here?.tab)?.cwd ||
    all.find(p => p.terminal && p.cwd && tabs.has(p.tab))?.cwd || space?.folder || "";
  const { wsl, windows } = environment();
  return { wsl, windows, cwd, space: space?.id, key: JSON.stringify([wsl, windows, space?.id, cwd]) };
}

// The reader and its sibling modules live in the installed mod. Avoid
// copying Python source through a command line or resolving it in a project.
const wslRun = 'path=$(wslpath -u "$1") || exit 2; exec python3 -I -B -S -X utf8 "$path" "$2"';
export async function read(where, request) {
  const source = (appHome() + "/mods/loopy-sessions/sessions.py").replace(/^\\\\\?\\(?=[a-z]:)/i, "");
  const data = JSON.stringify(request);
  if (data.length > 24000) throw Error("Too many open terminals to verify this session.");
  const args = ["-I", "-B", "-S", "-X", "utf8", source, data];
  const candidates = where.wsl ? [["/bin/sh", "-c", wslRun, "sessions", source, data]]
    : where.windows ? [["py", "-3", ...args], ["python", ...args]] : [["python3", ...args]];
  for (const [exe, ...argv] of candidates) {
    let result;
    try { result = await exec(exe, argv, { timeout: 20000, on: null }); }
    catch { continue; }
    if (result.code === 127 || result.code === 9009) continue;
    if (result.code) throw Error("Could not run the session reader. Check Python 3.9+ in this environment.");
    const reply = JSON.parse(result.stdout);
    if (reply.error) throw Error(reply.error);
    return reply;
  }
  throw Error("Sessions needs Python 3.9+ in this environment.");
}

// A one-shot reader has no socket. Only a cancelled search on that path
// needs an empty directory under the installed mod's app home.
export function searchSignal() {
  const id = randomUUID();
  const path = appHome() + "/data/loopy-sessions-cancel-" + id;
  let created;
  return {
    id,
    cancel() {
      created ??= fs.mkdir(path).then(() => true, () => false);
    },
    async finish() {
      // The request can complete while mkdir is still running.
      if (created && await created) await fs.rmdir(path).catch(() => {});
    },
  };
}

// Starting a reader through Herdr can take longer than the lookup itself.
// Warm just one invocation. An empty, single-use directory signals a click.
// Session identifiers and results never pass through the filesystem.
export function prepareJump(where, refs) {
  const gate = randomUUID();
  const path = appHome() + "/data/loopy-sessions-jump-" + gate;
  const task = read(where, { op: "running", terminals: refs, gate }).catch(() => null);
  return {
    task, signature: JSON.stringify(refs),
    async confirm() {
      try { await fs.mkdir(path); } catch { return null; }
      try {
        const reply = await task;
        return reply?.confirmed === gate ? reply : null;
      } finally {
        await fs.rmdir(path).catch(() => {});
      }
    },
  };
}

function resumeArgs(argv) {
  if (!Array.isArray(argv) || argv.length < 2 || argv.length > 6 || !argv.every(arg => typeof arg === "string")) return [];
  const basename = path => path.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|[mc]?js|ps1|sh)$/, "");
  if (basename(argv[0]) === "node") argv = argv.slice(1);
  const name = basename(argv[0]);
  let args = argv.slice(1);
  if (name === "codex") args = args.filter(s => s !== "--no-daemon" && s !== "--no-alt-screen");
  if (name === "agy" && args.length === 1 && args[0].startsWith("--conversation=")) args = args[0].split("=");
  if (args.length !== 2) return [];
  const [flag, value] = args;
  if (value.length > 4096 || /[\0\r\n]/.test(value)) return [];
  if (name === "pi" && flag === "--session" && /^(?:\/|[a-z]:[\\/]).*\.jsonl$/i.test(value)) return [name, flag, value];
  const flags = { codex: ["resume"], claude: ["--resume", "-r", "--session-id"], agy: ["--conversation", "-r"], pi: ["--session"] };
  return Object.hasOwn(flags, name) && flags[name].includes(flag) && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)
    ? [name, flag, value] : [];
}

export function agentKey(...names) {
  return names.map(s => String(s || "").replace(/\.exe$/i, "").toLowerCase().replace(/^claude[ -]code$/, "claude")
    .replace(/^antigravity(?:-cli)?$/, "agy").replace(/^pi-coding-agent$/, "pi").replace(/^codex-cli$/, "codex"))
    .find(key => Object.hasOwn(agents, key));
}

// Use the actual workspace membership even after a shell changes directory.
// Detached and unreported agents stay selectable, after the current project.
export function projectAddresses() {
  const space = spaces().find(s => s.active);
  if (!space || space.machine) return new Set();
  const tabs = new Set(space.tabs.map(tab => tab.id));
  const addresses = new Set(panes().filter(p => tabs.has(p.tab)).map(p => p.terminal));
  for (const a of reportedAgents()) if (a.space === space.id) addresses.add(a.address);
  return addresses;
}

// Keep arbitrary argv (which may contain prompts) and remote terminals out
// of the request. The reader confirms identities, never just the folder.
export function localTerminals(events = reportedAgents()) {
  const visible = new Map(panes().filter(p => p.terminal).map(p => [p.terminal, p]));
  const reports = new Map(events.map(r => [r.address, r]));
  const named = new Map(spaces().filter(s => !s.machine).flatMap(s => s.tabs)
    .filter(tab => tab.named).map(tab => [tab.id, tab.name]));
  const counts = new Map();
  for (const pane of visible.values()) counts.set(pane.tab, (counts.get(pane.tab) || 0) + 1);
  return terminals().filter(t => t.state === "live" && /^t[0-9a-z]+$/i.test(t.address)).map(t => {
    const pane = visible.get(t.address), fg = t.foreground ?? {}, report = reports.get(t.address);
    const agent = agentKey(report?.app, pane?.app, t.report?.app, t.program?.key, fg.name, pane?.program?.key);
    const title = agent === "codex" ? (pane?.title || report?.title || t.title || "").trim()
      .replace(/^(?:\p{S}\ufe0f?|\[ [!.] \])\s+/u, "").replace(/ \| [^|]+$/, "").slice(0, 240) : undefined;
    const state = report?.status ?? pane?.status ?? t.status;
    const status = ["blocked", "waiting", "error"].includes(state) ? "blocked"
      : ["working", "done"].includes(state) ? state : "idle";
    // A tab renamed above an editor split still names its only terminal.
    // A multi-terminal tab name cannot identify any one of its conversations.
    const single = pane && counts.get(pane.tab) === 1;
    const manual = pane?.name || report?.pane_name || (single && named.get(pane.tab));
    const name = manual ? manual.trim().slice(0, 160) : single ? "" : null;
    return { address: t.address, pid: t.pid, created: t.created_ms, agent, title, status, turn: t.turn, name, cwd: fg.cwd || pane?.cwd || t.cwd,
      argv: resumeArgs(t.argv), foreground: { pid: fg.pid, name: fg.name, cwd: fg.cwd, argv: resumeArgs(fg.argv) } };
  }).filter(t => t.agent || t.argv.length || t.foreground.argv.length);
}

// Activity is live Herdr state. Don't run Python again for a badge change.
export function identities(terminals) {
  return terminals.map(({ status, turn, name, ...ref }) => ref);
}

export function liveRows(items, terminals, running, windows) {
  const byId = new Map(), result = new Map();
  for (const t of terminals) {
    const match = running[t.address];
    if (match) byId.set(match.agent + "/" + match.id, { match, terminal: t });
  }
  for (const row of items) {
    const link = byId.get(row.agent + "/" + row.id);
    if (!link || (link.match.cwd && pathKey(link.match.cwd, windows) !== pathKey(row.cwd, windows))) continue;
    result.set(row.key, link.terminal);
  }
  return result;
}

export function reference(row) {
  return { key: row.key, id: row.id, cwd: row.cwd, agent: row.agent };
}

function pathKey(path, windows) {
  return windows ? path.replace(/^\\\\\?\\/, "").replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "") : path.replace(/\/+$/, "");
}

export function launch(where, row, result, before, root) {
  if (location()?.key !== where.key || where.remote) return;
  if (result.ambiguous) throw Error("This session may already be running. Check Projects first.");
  const live = localTerminals();
  const unchanged = (old, now) => old.address === now.address && old.pid === now.pid && old.created === now.created &&
    old.foreground.pid === now.foreground.pid && old.agent === now.agent &&
    JSON.stringify([old.argv, old.foreground.argv]) === JSON.stringify([now.argv, now.foreground.argv]);
  if (result.address) {
    const old = before.find(t => t.address === result.address);
    // Detaching a pane can drop its directory and title while the same
    // foreground process remains available through terminal.peek.
    if (!old || !live.some(t => unchanged(old, t) && (!old.cwd || !t.cwd || old.cwd === t.cwd) &&
        (!old.title || !t.title || old.title === t.title)))
      throw Error("The running terminal changed. Try again.");
    const pane = panes().find(p => p.terminal === old.address);
    return pane ? run("pane.focus", { pane: pane.pane }) : run("terminal.peek", { terminal: old.address });
  }
  if (live.some(t => (t.agent === row.agent || t.argv[0] === row.agent || t.foreground.argv[0] === row.agent) &&
      !before.some(old => unchanged(old, t)))) throw Error("The running terminals changed. Try again.");
  if (!result.ready || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(row.id)) throw Error("Invalid session.");
  const commands = { codex: ["codex", "resume", row.id], claude: ["claude", "--resume", row.id],
    agy: ["agy", "--conversation", row.id], pi: ["pi", "--session", result.file] };
  const valid = path => typeof path === "string" && !/[\0\r\n]/.test(path) &&
    (where.windows ? /^[a-z]:[\\/]/i.test(path) : path.startsWith("/"));
  if (!valid(row.cwd) || !Object.hasOwn(commands, row.agent) ||
      (row.agent === "pi" && (!valid(result.file) || !/\.jsonl$/i.test(result.file)))) throw Error("Invalid session location.");
  const key = path => pathKey(path, where.windows);
  const cwd = key(row.cwd), folder = root && key(root);
  const belongs = folder && (folder === cwd || cwd.startsWith(folder + "/"));
  const all = spaces().filter(s => !s.machine);
  const space = (belongs || key(where.cwd) === cwd) ? all.find(s => s.id === where.space)
    : all.find(s => s.folder && key(s.folder) === cwd);
  const args = { folder: row.cwd, argv: commands[row.agent] };
  if (space) run("tab.new", { ...args, space: space.id });
  else run("space.new", { ...args, machine: "" });
}
