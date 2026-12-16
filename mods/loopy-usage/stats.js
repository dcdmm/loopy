// Presentation helpers for account quota snapshots.
export const providers = [
  { id: "codex", name: "Codex", cli: "codex" },
  { id: "gemini", name: "Gemini", cli: "agy" },
  { id: "claude", name: "Claude Code", cli: "claude" },
];

export const cooldown = 30000;
export const nowSeconds = () => Math.floor(Date.now() / 1000);
const pad = n => String(n).padStart(2, "0");

export function timeAt(epoch, date = false) {
  const d = new Date(epoch * 1000);
  return (date ? `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ` : "") + `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function resetIn(reset, now) {
  if (!reset) return "No reset time";
  if (reset <= now) return "Reset · check again";
  const minutes = Math.ceil((reset - now) / 60), hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

// Persist just the last successful reading, never the raw client response.
export function snapshot(report) {
  if (!Number.isSafeInteger(report?.at) || report.at <= 0 || !Array.isArray(report.windows)) return null;
  const rows = [];
  for (const row of report.windows) {
    if (typeof row?.label !== "string" || !row.label) continue;
    const { label, group = "", remaining, reset = null } = row;
    if (typeof group !== "string" || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
    if (reset !== null && (!Number.isSafeInteger(reset) || reset <= 0)) continue;
    rows.push({ label, group, remaining, reset });
  }
  return rows.length ? { at: report.at, windows: rows } : null;
}

export function windows(report, now) {
  return (report?.windows ?? []).map(row => {
    // A short window can reset while a weekly reading is still useful.
    const expired = row.reset != null && row.reset <= now;
    const value = expired || !Number.isFinite(row.remaining) ? null : row.remaining;
    const text = value == null ? "—" : value > 0 && value < 1 ? "<1%" : value > 99 && value < 100 ? ">99%" : Math.round(value) + "%";
    const tone = value == null ? "dim" : value <= 10 ? "ansi1" : value <= 30 ? "ansi3" : "ansi2";
    return { ...row, value, text, tone, resetIn: resetIn(row.reset, now) };
  });
}

export function brief(rows) {
  const main = rows.filter(row => !row.group);
  return (main.length ? main : rows).slice(0, 2);
}

export function lowestRemaining(rows) {
  return rows.reduce((low, row) => row.value != null && (!low || row.value < low.value) ? row : low, null);
}

export function message(error, cli) {
  if (error === "signed-out") return "Signed out · quota skipped";
  if (error === "unverified") return "Login unverified · quota skipped";
  if (error === "missing") return `${cli} not found`;
  if (error === "python") return "Python 3.9+ required";
  if (error === "unavailable") return "No quota reported";
  if (error) return "Unable to refresh";
  return "Manual checks only";
}
