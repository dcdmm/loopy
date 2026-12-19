// Source control actions shared by the repository menu and the commit form.
// All values from a form, filename or ref travel as separate Git arguments.
import { oid, nameError } from "./git.js";

export const progress = { Merge: "merge", Rebase: "rebase", "Cherry-pick": "cherry-pick", Revert: "revert" };
export const operationActions = new Set(["continue", "skip", "abort"]);

export function worktrees(text) {
  // Git 2.34 lacks "worktree list -z". Do not act on ambiguous C-quoted paths.
  return text.trimEnd().split(/\n\n+/).flatMap((block, i) => {
    const [first, ...meta] = block.split("\n");
    const path = first.startsWith("worktree ") && first.slice(9);
    if (!path || path.startsWith('"') || meta.includes("bare") || meta.some(l => l.startsWith("prunable"))) return [];
    return [{ path, head: meta.find(s => s.startsWith("HEAD "))?.slice(5),
      branch: meta.find(s => s.startsWith("branch refs/heads/"))?.slice(18),
      main: i === 0, locked: meta.some(s => s.startsWith("locked")) }];
  });
}

export function groups(status) {
  const { staged, unstaged } = status;
  const conflicts = [], tracked = [], untracked = [];
  for (const f of unstaged) (f.mark === "!" ? conflicts : f.mark === "U" ? untracked : tracked).push(f);
  return [
    { id: "merge", label: "Merge Changes", files: conflicts },
    { id: "staged", label: "Staged Changes", files: staged },
    { id: "unstaged", label: "Changes", files: tracked },
    { id: "untracked", label: "Untracked Changes", files: untracked },
  ].filter(g => g.files.length);
}

// Selection is confined to one group. A partially staged file has two
// distinct rows with different actions, even if their paths are identical.
export function selectFiles(previous, id, files, path, modifiers = {}) {
  const anchor = previous?.id === id ? files.findIndex(f => f.path === previous.anchor) : -1;
  const index = files.findIndex(f => f.path === path);
  if (index === -1) return null;
  const toggle = modifiers.control || modifiers.platform;
  const paths = new Set();
  if (toggle && previous?.id === id)
    for (const f of files) if (previous.paths.has(f.path)) paths.add(f.path);
  if (modifiers.shift && anchor !== -1) {
    for (const f of files.slice(Math.min(anchor, index), Math.max(anchor, index) + 1)) paths.add(f.path);
    return { id, paths, anchor: previous.anchor };
  }
  if (paths.has(path)) paths.delete(path); else paths.add(path);
  return { id, paths, anchor: path };
}

export function byFolder(files) {
  const folders = new Map([["", []]]);
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const folder = slash === -1 ? "" : file.path.slice(0, slash);
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder).push(file);
  }
  return folders;
}

export const safePath = path => typeof path === "string" && !/^(?:[a-z]:|[\\/])|\0/i.test(path)
  && path.split(/[\\/]/).every(p => p && ![".", "..", ".git"].includes(p.toLowerCase()));
const value = name => typeof name === "string" && name.trim() && !/^[\s-]|[\0\r\n]/.test(name);
export const validRemote = url => value(url) && !/::|^https?:\/\/[^/]*@/i.test(url)
  && /^(?:https?:\/\/|ssh:\/\/|git:\/\/|git@[^:]+:|\/|[a-z]:[\\/]|\.{1,2}\/)/i.test(url);
export const validName = name => value(name) && !nameError(name);

export function formError(r) {
  if (r.op === "clone" || r.op === "remote-add") {
    if (!validRemote(r.url)) return "Use HTTPS, SSH or a local path. Keep credentials out of URLs.";
  }
  if (["remote-add", "remote-rename", "branch-rename", "worktree-add"].includes(r.op) && !validName(r.name))
    return "Enter a valid Git name.";
  if (r.op === "clone" && (!safePath(r.folder) || !value(r.folder) || /[\\/]/.test(r.folder)))
    return "Choose one new folder name.";
  if (r.op === "worktree-add" && (!value(r.folder) || !/^(?:\/|[a-z]:[\\/])/i.test(r.folder)))
    return "Choose an absolute path for the new worktree.";
  return null;
}

// Git's normal "worktree remove" refuses dirty trees but deletes ignored files.
// Ask only on removal, keeping ignored directory contents grouped under "dir/".
async function inspectRemoval(r, git) {
  // Git may warn about unreadable directories and still exit successfully.
  // Only ignore WSL's launcher messages, as in git-guard.js.
  const failed = result => result.code !== 0 || result.stderr.replaceAll("\0", "").trim().replace(/^(?:wsl:[^\n]*(?:\n|$))+/i, "");
  const unreadable = { error: "Could not verify the worktree and its ignored files. Nothing was removed." };
  const current = await git(["-c", "core.quotepath=false", "worktree", "list", "--porcelain"]);
  if (failed(current)) return unreadable;
  const item = worktrees(current.stdout).find(w => w.path === r.folder);
  if (!item || item.main || item.locked || item.path === r.root || !oid(item.head))
    return { error: "Choose another unlocked linked worktree" };

  const status = await git(["-C", item.path, "status", "--porcelain=v2", "--branch", "--no-ahead-behind",
    "-z", "--no-renames", "--untracked-files=normal", "--ignored=matching"]);
  const branch = item.branch ?? null;
  const entries = status.stdout.split("\0");
  if (failed(status) || entries.pop() !== "" || status.stdout.includes("\uFFFD") ||
      !entries.includes("# branch.oid " + item.head) || !entries.includes("# branch.head " + (branch ?? "(detached)")))
    return unreadable;
  const ignored = [];
  for (const entry of entries) {
    if (entry.startsWith("# ")) continue;
    if (!entry.startsWith("! ") || entry.length < 3)
      return { error: "Commit, stash or move local changes and untracked files before removing the worktree." };
    ignored.push(entry.slice(2));
  }
  return { removal: { folder: item.path, branch, head: item.head, ignored } };
}

export async function extraAction(r, { git, write, net, done }) {
  const error = formError(r);
  if (error) return { error };
  const apply = async (args, note) => done(await write(args), "Git could not complete the action", note);
  switch (r.op) {
    case "init": return apply(["init", "."], "Repository initialized");
    case "clone": return done(await net(["clone", "--", r.url, r.folder]), "Clone failed", "Cloned into " + r.folder);
    case "remote-add": return apply(["remote", "add", "--", r.name, r.url], "Remote added");
    case "remote-rename":
    case "remote-remove":
      if (!value(r.remote)) return { error: "Choose a remote" };
      // Git 2.34 parses these two subcommands by argument count, without "--".
      return apply(["remote", ...(r.op === "remote-remove" ? ["remove", r.remote] : ["rename", r.remote, r.name])]);
    case "branch-rename":
      if (!validName(r.branch)) return { error: "Choose a local branch" };
      return apply(["branch", "-m", "--", r.branch, r.name]);
    case "worktree-add": return apply(["worktree", "add", "-b", r.name, "--", r.folder, "HEAD"], "Worktree created");
    case "worktree-check": return inspectRemoval(r, git);
    case "worktree-remove": {
      const { removal, error } = await inspectRemoval(r, git);
      if (error) return { error };
      const seen = r.removal;
      if (seen?.folder !== removal.folder || seen.branch !== removal.branch || seen.head !== removal.head ||
          !Array.isArray(seen.ignored) || seen.ignored.length !== removal.ignored.length ||
          removal.ignored.some((path, i) => seen.ignored[i] !== path))
        return { error: "The worktree or its ignored files changed. Review it again before removing it." };
      return apply(["worktree", "remove", "--", removal.folder], "Worktree removed");
    }
    case "merge":
    case "rebase":
    case "cherry-pick":
    case "revert":
    case "detach":
      if (!oid(r.sha)) return { error: "Choose a commit again" };
      if (r.op === "detach") return apply(["switch", "--detach", r.sha]);
      return apply([r.op, ...(["merge", "revert"].includes(r.op) ? ["--no-edit"] : []), r.sha]);
    case "continue":
    case "abort":
    case "skip": {
      const cmd = progress[r.operation];
      if (!cmd || (cmd === "merge" && r.op === "skip")) return { error: "No matching operation in progress" };
      return done(await net([cmd, "--" + r.op]), "Operation could not be completed");
    }
    case "undo": {
      const parent = await git(["rev-parse", "--verify", "HEAD^"]);
      if (parent.code !== 0 || !oid(parent.stdout.trim())) return { error: "The initial commit has no parent" };
      return apply(["reset", "--soft", parent.stdout.trim()], "Last commit undone. Its changes remain staged.");
    }
    case "amend":
      return apply(["commit", "--amend", ...(r.message?.trim() ? ["-m", r.message] : ["--no-edit"])], "Commit amended");
    case "pull-rebase": return done(await net(["pull", "--rebase"]), "Pull with rebase failed");
    case "sync": {
      if (!value(r.remote) || !validName(r.branch) || !validName(r.remoteBranch)) return { error: "Publish this branch first" };
      const pull = await net(["pull", "--ff-only", "--", r.remote, "refs/heads/" + r.remoteBranch]);
      if (pull.code !== 0) return done(pull, "Pull failed. Nothing was pushed.");
      const [head, tip, upstream] = await Promise.all([git(["symbolic-ref", "-q", "HEAD"]),
        git(["rev-parse", "--verify", "HEAD"]), git(["rev-parse", "--verify", "FETCH_HEAD"])]);
      const from = tip.stdout.trim();
      if (head.stdout.trim() !== "refs/heads/" + r.branch || !oid(from)
        || (from !== r.sha && from !== upstream.stdout.trim())) return { error: "HEAD changed while syncing. Nothing was pushed." };
      return done(await net(["push", "--", r.remote, from + ":refs/heads/" + r.remoteBranch]), "Push failed", "Changes synchronized");
    }
    default: return { error: "Unknown Git action" };
  }
}
