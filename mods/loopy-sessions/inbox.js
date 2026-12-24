import { agents as reports, keys, nextCommand, notify, run, settings } from "herdr";
import { agentKey, agents } from "./reader.js";
import { bindTerminalPaste, pasteTerminal } from "./terminal-paste.js";

// The always-mounted command listener and the sidebar have separate module
// instances. Share only live event IDs, never titles, prompts or transcripts.
const slot = Symbol.for("loopy-sessions.inbox");
const state = () => globalThis[slot] ??= { handled: new Set() };
const sections = [
  ["blocked", "Needs Attention"], ["done", "New Results"],
  ["working", "Working"], ["handled", "Handled"],
];

// Herdr already reports agents across projects, including sub-agents. Using
// these reports avoids any dependency on history, Python or a process scan.
export function snapshot(query = "", filter = null, events = reports()) {
  const host = settings()?.wsl || null;
  const { handled } = state();
  const groups = { blocked: [], done: [], working: [], handled: [] };
  const current = new Set(), needle = query.toLowerCase();
  for (const a of events) {
    if (!/^t[0-9a-z]+$/i.test(a.address)) continue;
    const status = ["waiting", "error"].includes(a.status) ? "blocked" : a.status;
    if (status !== "blocked" && status !== "done" && status !== "working") continue;
    // A fresh report can have the same status as the one we acknowledged.
    const key = JSON.stringify([host, a.address, a.space, a.app, a.status, a.since, a.seq]);
    current.add(key);
    const agent = agentKey(a.app, a.program?.key);
    if (filter && agent !== filter) continue;
    const label = agents[agent]?.label || a.program?.name || a.app || "Agent";
    const title = a.pane_name || a.title?.replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?\s*)/u, "").trim() || a.tab_name || label;
    const project = a.space_name || a.tab_name || "";
    if (needle && ![title, label, project, a.address].some(s => s.toLowerCase().includes(needle))) continue;
    const acknowledged = handled.has(key);
    groups[acknowledged ? "handled" : status].push({
      key, agent, title, label, acknowledged, updated: a.since, project,
      terminal: { address: a.address, status, focused: a.focused },
    });
  }
  for (const key of handled) if (!current.has(key)) handled.delete(key);
  return groups;
}

export function inboxRows(groups, folded) {
  const rows = [];
  for (const [id, group] of sections) {
    const key = "inbox-" + id, items = groups[id];
    if (!items.length) continue;
    rows.push({ key, group, count: items.length });
    if (!folded.has(key)) rows.push(...items);
  }
  return rows;
}

// Recheck even a queued menu action: never dismiss or focus a newer report.
export function actOnReport(key, action) {
  const row = Object.values(snapshot()).flat().find(r => r.key === key);
  if (!row) return;
  if (action === "focus") run("agent.focus", { terminal: row.terminal.address });
  else if (action === "restore") state().handled.delete(key);
  else if (action === "acknowledge") state().handled.add(key);
}

export function nextPending(query, filter) {
  const { blocked, done } = snapshot(query, filter);
  const pending = blocked.concat(done);
  if (!pending.length) return notify({ title: "No agents need attention", timeout: 2000 });
  const at = pending.findIndex(row => row.terminal.focused);
  run("agent.focus", { terminal: pending[(at + 1) % pending.length].terminal.address });
}

export function nextHint() {
  const shortcut = state().shortcut;
  return "Next pending agent across projects" + (shortcut ? " · " + shortcut : "");
}

// The layout observer is the only consumer of nextCommand, even with Sessions hidden.
export function listenInbox(cx) {
  const bindings = keys(), command = "loopy-sessions.next-attention";
  const previous = bindings.find(b => b.action === command);
  state().shortcut = previous?.keys;
  if (!previous && !bindings.some(b => /^alt-f8(?:\s|$)/i.test(b.keys?.trim()))) {
    cx.bind_keys([{ keystroke: "alt-f8", context: "layout == loopy", action: command }]);
    state().shortcut = "Alt+F8";
  }
  const paste = bindTerminalPaste(cx, bindings);
  cx.spawn(async task => {
    for (;;) {
      const action = await nextCommand();
      if (action === "next-attention") nextPending();
      else if (action === "paste" && paste) pasteTerminal(task);
    }
  });
}
