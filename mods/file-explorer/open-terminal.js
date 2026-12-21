import { notify, run, spaces } from "herdr";

// A layout terminal can show a different machine than the selected space.
// Recheck the original tab and machine before handing Herdr a literal folder.
export function openTerminal(folder, on, tab) {
  const space = spaces().find(s => s.active);
  if (!tab || !space?.id || !space.tabs.some(t => t.active && t.id === tab) || (space.machine ?? null) !== (on ?? null)) {
    return notify({ title: "Can't open terminal", body: "Open this folder in the active project on the same machine." });
  }
  if (typeof folder !== "string" || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(folder) || folder.includes("\0")) {
    return notify({ title: "Can't open terminal", body: "Choose an absolute folder path." });
  }
  const launcher = globalThis[Symbol.for("loopy-projects.launcher")];
  if (!on && launcher?.openFolder && launcher.active()) return launcher.openFolder(space.id, folder);
  run("tab.new", { space: space.id, folder });
}
