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

// Treat a file replacing a directory (or the reverse) as a collision too.
export function collidesWith(incoming, ignoreCase) {
  const normalize = ignoreCase ? path => path.toLowerCase() : path => path;
  const files = new Set(incoming.map(normalize)), dirs = new Set();
  for (const path of files) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) dirs.add(path.slice(0, i));
  }
  return name => {
    const path = normalize(name);
    if (dirs.has(path) || files.has(path)) return true;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      if (files.has(path.slice(0, i))) return true;
    }
    return false;
  };
}

// Git can move additions into a directory renamed on the other side of a
// merge, even when the merge ends in a conflict. Consider those destinations
// without changing Git's rename settings or blocking unrelated siblings.
async function renamedPaths(git, paths, op, sha, incoming) {
  let base, other = sha;
  if (op === "cherry-pick" || op === "revert") {
    const parents = await git(["rev-list", "--parents", "-n1", sha, "--"]);
    if (parents.code !== 0) throw Error("Could not check the commit's parent.");
    base = parents.stdout.trim().split(" ")[1];
    if (!base) return;
    if (op === "revert") [base, other] = [other, base];
  } else {
    const common = await git(["merge-base", "HEAD", sha]);
    if (common.code !== 0) throw Error("Could not find a common ancestor for the merge.");
    base = common.stdout.trim();
    if (base === sha) return;
  }
  const changes = async tip => {
    const entries = await paths(["diff", "--name-status", "-z", "--find-renames", "--diff-filter=AR", base, tip, "--"]);
    const added = [], moves = new Map();
    for (let i = 0; i < entries.length;) {
      const kind = entries[i++], from = entries[i++];
      if (kind === "A") { added.push(from); continue; }
      const to = entries[i++];
      if (!kind.startsWith("R") || !to) throw Error("Could not check Git renames.");
      added.push(to);
      let a = from.lastIndexOf("/"), b = to.lastIndexOf("/");
      while (a >= 0) {
        const source = from.slice(0, a + 1), dest = to.slice(0, b + 1);
        if (source === dest) break;
        if (!moves.has(source)) moves.set(source, new Set());
        moves.get(source).add(dest);
        if (b < 0 || from.slice(0, a).split("/").pop() !== to.slice(0, b).split("/").pop()) break;
        a = from.lastIndexOf("/", a - 1);
        b = to.lastIndexOf("/", b - 1);
      }
    }
    return { added, moves };
  };
  const [local, target] = await Promise.all([changes("HEAD"), changes(other)]);
  let remaining = 50000;
  const project = (files, moves) => {
    if (!moves.size) return;
    for (const path of files) {
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
        for (const dest of moves.get(path.slice(0, i + 1)) ?? []) {
          if (--remaining < 0) throw Error("Too many possible rename destinations to check safely.");
          incoming.push(dest + path.slice(i + 1));
        }
      }
    }
  };
  if (op === "rebase") project(incoming.slice(), target.moves);
  project(target.added, local.moves);
  project(local.added, target.moves);
}

// A merge strategy, cherry-pick or rebase can overwrite ignored files even
// when normal untracked-file protection is enabled. Compare incoming names
// with the ignored files on disk. Do not stash secrets or touch the index.
async function incomingConflict(git, op, sha) {
  const unreadable = "Could not verify ignored files. Check the working tree before retrying.";
  const paths = async args => {
    const result = await git(args);
    const warnings = result.stderr.replaceAll("\0", "").trim().replace(/^(?:wsl:[^\n]*(?:\n|$))+/i, "");
    if (result.code !== 0 || warnings || result.stdout.includes("\uFFFD") ||
        (result.stdout && !result.stdout.endsWith("\0"))) throw Error(unreadable);
    return result.stdout ? result.stdout.slice(0, -1).split("\0") : [];
  };
  const names = ["--name-only", "-z", "--no-renames"];
  // Compare with the index, including staged deletions. For a single patch
  // a modification can also restore a path during a modify/delete conflict.
  const incoming = op === "cherry-pick" || op === "revert"
    ? await paths(["diff-tree", "-r", "--root", "--no-commit-id", ...names, op === "revert" ? "--diff-filter=DMT" : "--diff-filter=AMT", sha, "--"])
    : await paths(["diff", "--cached", ...names, "--diff-filter=D", sha, "--"]);
  if (op === "rebase") {
    // Local commits can add and then delete a file during replay.
    for (const path of await paths(["log", "--format=", ...names, "--diff-filter=AMT", sha + "..HEAD", "--"])) incoming.push(path);
  }
  if (!incoming.length) return null;
  const ls = ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard"];
  const [ignored, setting] = await Promise.all([
    paths([...ls, "--directory", "--no-empty-directory"]),
    git(["config", "--type=bool", "--default=false", "core.ignoreCase"]),
  ]);
  if (setting.code !== 0) throw Error(unreadable);
  if (!ignored.length) return null;
  if (op !== "ff" && incoming.some(path => path.includes("/"))) await renamedPaths(git, paths, op, sha, incoming);
  const collision = collidesWith(incoming, setting.stdout.trim() === "true");
  for (const name of ignored) {
    if (!name.endsWith("/")) {
      if (collision(name)) return name;
      continue;
    }
    // Expand only a potentially overlapping ignored directory. Different
    // siblings in the same directory must not prevent an ordinary update.
    const dir = name.slice(0, -1);
    if (!collision(dir)) continue;
    const conflict = (await paths([...ls, "--", dir])).find(collision);
    if (conflict) return conflict;
  }
  return null;
}

export async function extraAction(r, { git, write, net, done }) {
  const error = formError(r);
  if (error) return { error };
  const apply = async (args, note) => done(await write(args), "Git could not complete the action", note);
  const integrate = async (op, sha) => {
    const conflict = await incomingConflict(git, op, sha);
    if (conflict) return { error: `Git would overwrite the ignored file “${conflict}”. Move it out of the way first.` };
    if (op === "ff") return apply(["merge", "--ff-only", "--no-overwrite-ignore", sha]);
    if (op === "merge") return apply(["merge", "--no-edit", "--no-overwrite-ignore", sha]);
    return apply([op, ...(op === "revert" ? ["--no-edit"] : []), sha]);
  };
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
      if (r.op === "detach") return apply(["switch", "--no-overwrite-ignore", "--detach", r.sha]);
      return integrate(r.op, r.sha);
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
    case "pull":
    case "pull-rebase":
    case "sync": {
      // Pull has no --no-overwrite-ignore. Fetch first, inspect the exact
      // incoming commit, then integrate that same ID before any push.
      const sync = r.op === "sync";
      if (sync && (!value(r.remote) || !validName(r.branch) || !validName(r.remoteBranch))) return { error: "Publish this branch first" };
      const [before, branch] = await Promise.all([git(["rev-parse", "--verify", "HEAD"]), git(["symbolic-ref", "-q", "HEAD"])]);
      if (before.code || branch.code) return { error: "Choose a branch with a commit before pulling." };
      const ref = branch.stdout.trim();
      if (sync && (ref !== "refs/heads/" + r.branch || before.stdout.trim() !== r.sha))
        return { error: "The checkout changed. Refresh before syncing." };
      let remote = r.remote, source = "refs/heads/" + r.remoteBranch;
      if (!sync) {
        // Fetch the configured branch explicitly. A generic fetch can succeed
        // while leaving a stale upstream ref after a remote branch was deleted.
        const tracked = await git(["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", ref]);
        [remote, source] = tracked.stdout.trim().split("\0");
        if (tracked.code || !remote || !source) return { error: "Choose an upstream branch before pulling." };
      }
      const fetched = await net(["fetch", "--", remote, source]);
      if (fetched.code) return done(fetched, "Fetch failed");
      const target = await git(["rev-parse", "-q", "--verify", "FETCH_HEAD^{commit}"]);
      const sha = target.stdout.trim();
      if (target.code || !oid(sha)) return { error: "Could not verify the fetched commit." };
      const [current, head] = await Promise.all([git(["symbolic-ref", "-q", "HEAD"]), git(["rev-parse", "--verify", "HEAD"])]);
      if (current.stdout !== branch.stdout || head.stdout !== before.stdout)
        return { error: "The checkout changed during fetch. Refresh and retry." };
      const result = await integrate(r.op === "pull-rebase" ? "rebase" : "ff", sha);
      if (result.error || !sync) return result;
      const [after, tip] = await Promise.all([git(["symbolic-ref", "-q", "HEAD"]), git(["rev-parse", "--verify", "HEAD"])]);
      const from = tip.stdout.trim();
      if (after.stdout !== branch.stdout || !oid(from) || (from !== r.sha && from !== sha))
        return { error: "HEAD changed while syncing. Nothing was pushed." };
      return done(await net(["push", "--", remote, from + ":" + source]), "Push failed", "Changes synchronized");
    }
    default: return { error: "Unknown Git action" };
  }
}
