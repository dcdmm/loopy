// The Sessions stack child may not be mounted yet when a terminal is
// renamed. Keep only explicit names, keyed by host and conversation ID.
import { panes, shared, setShared, settings, spaces, window } from "herdr";
import { identities, localTerminals, read } from "./reader.js";

const key = where => "loopy.sessions.names." + (where.wsl ? "wsl:" + where.wsl : where.windows ? "windows" : "local");

export function savedNames(where) {
  const stored = shared(key(where));
  return stored && typeof stored === "object" ? stored : {};
}

function environment() {
  const wsl = settings()?.wsl || null;
  return { wsl, windows: window()?.platform === "windows" && !wsl };
}

function identity(t) {
  return JSON.stringify([t.address, t.created, t.pid, t.foreground.pid, t.agent]);
}

export class NameObserver {
  // Herdr schedules this on live data changes. Only a newly observed
  // manual name or an explicit reset needs a local identity check.
  observe(cx) {
    if (!this.seen?.size && !panes().some(p => p.name && p.terminal) &&
        !spaces().some(s => !s.machine && s.tabs.some(t => t.named))) return;
    const where = environment(), host = key(where);
    const terminals = localTerminals();
    const prior = this.host === host ? this.seen : null;
    this.host = host;
    this.seen = new Map();
    const edits = new Map();
    for (const terminal of terminals) {
      const id = identity(terminal), name = terminal.name;
      const previous = prior?.get(id);
      if (name == null) {
        // A detached terminal or a second split is not a name reset.
        if (previous) this.seen.set(id, previous);
        continue;
      }
      if (name) this.seen.set(id, name);
      if (name !== (previous || "")) edits.set(id, name);
    }
    if (!edits.size) return;
    cx.spawn(async () => {
      try {
        const { running } = await read(where, { op: "running", terminals: identities(terminals), verifyFolders: true });
        if (this.closed || key(environment()) !== host) return;
        const saved = new Map(Object.entries(savedNames(where)));
        let changed = false;
        for (const t of localTerminals()) {
          const edit = edits.get(identity(t)), match = running[t.address];
          if (edit == null || t.name !== edit || !match) continue;
          const session = match.agent + "/" + match.id;
          if ((saved.get(session) || "") === edit) continue;
          saved.delete(session);
          if (edit) saved.set(session, edit);
          changed = true;
        }
        if (!changed) return;
        while (saved.size > 256) saved.delete(saved.keys().next().value);
        setShared(key(where), Object.fromEntries(saved));
      } catch { /* A missing interpreter must never block a native rename. */ }
    });
  }
}
