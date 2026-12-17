// Herdr can deliver commands to the focused view of the mod. The tab strip,
// panel and review pane all route Source Control actions to one panel.
import { focused, run, shared, setShared } from "herdr";

export const NAV = "loopy-git.navigate";
const views = new Set(["source-control", "open-diff", "open-graph", "open-refs", "commit-menu",
  "refresh", "branches", "write", "fetch", "pull", "push", "sync", "stage-all", "unstage-all"]);
export function navigate(name, commit) {
  if (!views.has(name)) return false;
  const tab = focused()?.tab, at = Date.now(), pending = shared(NAV);
  if (pending?.name === name && pending.tab === tab && !commit && at - pending.at < 250) return true;
  run("layout.select", { stack: "panel-body", child: "git" });
  run("layout.show", { id: "sidebar" });
  setShared(NAV, { name, tab, at, ...(commit ? { commit } : {}) });
  return true;
}
