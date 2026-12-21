// Use the existing Files view's lifetime. No shell startup hooks or background service.
import { settings } from "herdr";
import { parseSettings, readSettings } from "./exclude-store.js";
import { manageTrash, wsl } from "./ops.js";

const DAY = 86400000;
const checked = new Map();
const pending = new Set();

export async function checkTrash(files) {
  if (files.closed || !wsl(files.on)) return;
  const distro = settings().wsl;
  if (pending.has(distro)) return;
  pending.add(distro);
  try {
    // A malformed or missing file must never authorize a cleanup.
    const raw = await readSettings();
    if (raw == null || files.closed || !wsl(files.on) || distro !== settings().wsl) return;
    const { policy } = parseSettings(raw);
    if (!policy.autoClean) return;
    const last = checked.get(distro);
    if (last && Date.now() - last < policy.intervalDays * DAY) return;
    // The helper enforces the interval across app restarts and windows.
    await manageTrash("cleanup", policy, distro);
    checked.set(distro, Date.now());
  } catch {
    // Keep data when the helper, filesystem or configuration is unavailable.
    // The next timer tick can retry without blocking the tree or showing a popup.
  } finally {
    pending.delete(distro);
  }
}

export function scheduleTrash(files, cx) {
  if (!wsl()) return;
  const check = cx => cx.spawn(() => checkTrash(files));
  cx.timer.after(15000, check);
  cx.timer.every(3600000, check);
}
