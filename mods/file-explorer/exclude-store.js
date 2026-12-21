import { appHome, readTextFile, watchFolder, writeTextFile } from "herdr";
import { publishExcludes, validatePattern } from "./exclude.js";

const folder = () => appHome() + "/loopy";
export const settingsPath = () => folder() + "/settings.json";
export const readSettings = () => readTextFile(settingsPath());

export const TRASH_DEFAULTS = Object.freeze({
  "autoClean": true,
  "retentionDays": 30,
  "maxSizeGB": 5,
  "intervalDays": 1
});

function trashPolicy(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(TRASH_DEFAULTS, key)))
    throw Error("Invalid files.trash settings.");
  const policy = { ...TRASH_DEFAULTS, ...value };
  if (typeof policy.autoClean !== "boolean") throw Error("files.trash.autoClean must be true or false.");
  for (const [key, limit] of [["retentionDays", 3650], ["maxSizeGB", 1024], ["intervalDays", 365]]) {
    if (!Number.isInteger(policy[key]) || policy[key] < 1 || policy[key] > limit)
      throw Error(`files.trash.${key} requires a whole number from 1 to ${limit}.`);
  }
  return policy;
}

export function parseSettings(text) {
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw Error("Invalid JSON in loopy/settings.json."); }
  const map = data?.["files.exclude"];
  if (!map || typeof map !== "object" || Array.isArray(map))
    throw Error("files.exclude must be an object.");
  if (Object.keys(map).length > 64) throw Error("Up to 64 patterns.");
  for (const [pattern, on] of Object.entries(map)) {
    const error = validatePattern(pattern);
    if (error) throw Error(error);
    if (typeof on !== "boolean") throw Error("Each pattern needs true or false.");
  }
  const enabled = data["files.excludeEnabled"];
  if (enabled !== undefined && typeof enabled !== "boolean")
    throw Error("files.excludeEnabled must be true or false.");
  return { map, enabled: enabled !== false, policy: trashPolicy(data["files.trash"]), data };
}

// Preserve unknown settings and the original text of untouched drafts.
export function formatSettings(raw, map, enabled = true, policy, includePolicy = false) {
  const current = raw === null ? null : parseSettings(raw);
  const changed = policy && (JSON.stringify(trashPolicy(policy)) !== JSON.stringify(current?.policy)
    || (includePolicy && !current?.data["files.trash"]));
  if (!changed && current?.enabled === enabled && JSON.stringify(current.map) === JSON.stringify(map)) return raw;
  const data = current?.data ?? {};
  data["files.exclude"] = map;
  if (!enabled || Object.hasOwn(data, "files.excludeEnabled")) data["files.excludeEnabled"] = enabled;
  if (changed) data["files.trash"] = policy;
  return JSON.stringify(data, null, 2) + "\n";
}

let revision = 0;
export async function saveSettings(text, expected) {
  const { map, enabled } = parseSettings(text);
  // Even an unchanged draft may have been superseded by an external edit.
  const conflict = "Settings changed on disk. Reload before saving.";
  if (text === expected) {
    if (await readSettings() !== expected) throw Error(conflict);
  } else {
    try { await writeTextFile(settingsPath(), text, expected); }
    catch (error) {
      if (await readSettings() !== expected) throw Error(conflict);
      throw error;
    }
  }
  revision++;
  publishExcludes(map, enabled);
}

// Arm the watch before reading. A rename during the read will trigger another
// pass even if events arrive before the first snapshot is ready.
export class RuleWatcher {
  start(cx) {
    this.stop();
    const session = this.session = {};
    cx.spawn(async cx => {
      while (this.session === session) {
        let wake, changed = false;
        try {
          session.pending = watchFolder(folder());
          wake = session.pending.then(paths => changed = paths.length > 0, () => false);
        } catch { /* Retry below when the folder or host watch is unavailable. */ }
        const before = revision;
        try {
          const text = await readSettings();
          if (this.session !== session) return;
          if (text !== null && !changed && before === revision) {
            const { map, enabled } = parseSettings(text);
            publishExcludes(map, enabled);
          }
        } catch { /* Retain the last valid rules while the file is being edited. */ }
        if (this.session !== session) return;
        const event = await wake;
        if (this.session !== session) return;
        await cx.sleep(event ? 60 : 5000);
      }
    });
  }

  stop() {
    const old = this.session;
    this.session = null;
    old?.pending?.cancel();
  }
}
