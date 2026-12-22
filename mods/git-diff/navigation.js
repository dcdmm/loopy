// Herdr can deliver commands to the focused view of the mod. The tab strip,
// panel and review pane all route Source Control actions to one panel.
import { focused, run, shared, setShared } from "herdr";

export const NAV = "loopy-git.navigate";
export const SIDEBAR_LIST = "loopy-git.sidebar-list";

// A merge can show different files depending on which parent is being reviewed.
export function hasSidebarList(tree, panel, req, wsl) {
  const source = req?.source;
  if (!panel || !source || source.kind !== panel.kind || req.root !== panel.root
    || (req.on ?? null) !== panel.on || (wsl ?? null) !== panel.wsl) return false;
  if (source.kind === "commit" && (source.sha !== panel.sha || (source.parent ?? null) !== panel.parent)) return false;
  const visible = node => {
    if (!node || node.hidden) return false;
    if (node.content?.mod === "git-diff" && node.content.props?.scm) return true;
    return node.children?.some(child => (node.type !== "stack" || node.active === child.id) && visible(child)) ?? false;
  };
  return visible(tree);
}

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
