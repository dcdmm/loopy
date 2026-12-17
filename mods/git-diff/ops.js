// What the panel does to a repository, and how its menu and dialogs ask for it.
//
// A menu or a dialog is a short-lived copy of this mod: it is gone before a program it started
// could answer. So it leaves a request in shared state, and the panel, which stays, takes it,
// runs it and reports what went wrong. Every request has { op, root, on }, and may have
// `expect`: what must still be true when it runs (below). A request is one of:
//   { op: "fetch" }                              every remote, pruning branches gone from them
//   { op: "pull" }                               the current branch, fast-forward only
//   { op: "push", branch, remote, remoteBranch?, track }   never forced; track: also set the
//                                                upstream; remoteBranch: when its name differs
//   { op: "forward", branch, remote, remoteBranch }  a branch that is not the current one, up to
//                                                its remote's: git refuses unless it is a fast-forward
//   { op: "switch", branch }                     a local branch
//   { op: "track", name }                        a remote branch ("origin/x"), as a local one
//   { op: "branch", name, at, go }               a new branch at `at`; go: switch to it
//   { op: "branch-delete", name, force? }        force only after a second confirmation
//   { op: "tag", name, at }   { op: "tag-delete", name }   { op: "tag-push", name, remote }
//   { op: "stash", message? }                    everything uncommitted, untracked files too
//   { op: "stash-apply", ref }   { op: "stash-pop", ref }   { op: "stash-drop", ref }
//   { op: "stage", paths }  { op: "unstage", paths }     paths under root; none: everything
//   { op: "discard", path }                      the file's changes, staged ones too, kept as a stash
//   { op: "discard-all", includeUntracked }      both tracked groups, optionally untracked, kept as one stash
//   { op: "commit", message, all }               all: stage everything first
//   { op: "copy", text }   { op: "url", url }   { op: "edit", path }   { op: "show", sha }
//   { op: "failure", run }                        opens the failed run's read-only inspector
//   { op: "repo", to }   { op: "writer", id }    the panel's own (main.js): no program is run,
//                                                or none on the repository
//   { op: "open-checkout", branch, space? }      navigate to a terminal already on that branch
//
// `expect` is { branch?, refs?: [[name, sha]] }: the branch HEAD is on (null: detached) and
// what names must still lead to. The panel shows what was true a moment ago, and an agent may
// have switched branch, or a stash may have moved down the list, between the click and the
// run: then the request is refused and nothing is touched.

import { exec, shared, setShared, home } from "herdr";
import { READ, statusArgs, refArgs, stashArgs, parseStatus, oid } from "./git.js";
import { extraAction, operationActions, validName, safePath } from "./workflow.js";
import { guard, probe, PROBE, parseProbe } from "./git-guard.js";
import { sh } from "./sh.js";
export { probe };

const KEY = "loopy-git.request";
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;
// A push or a fetch waits for the network, and a commit for the repository's hooks.
const LONG = 120000;

export function request(r) {
  // Branch/tag creation already uses "at" for its starting revision.
  setShared(KEY, { ...r, requestedAt: Date.now() });
}

export const waiting = () => Boolean(shared(KEY));

// The waiting request, taken: nobody else gets it. `mine` says whether it is for the copy
// that asks (its repository): another copy's is left for that one, until it is too old.
export function take(mine) {
  const r = shared(KEY);
  if (!r) return null;
  const fresh = Date.now() - (r.requestedAt ?? 0) < FRESH;
  if (fresh && !mine(r)) return null;
  setShared(KEY, null);
  return fresh ? r : null;
}

// The repositories under a folder: the folders that hold a `.git`, as deep as $2 says, without
// going into Git metadata, into the folders of installed packages or into a site's
// uploaded files (`uploads`: half a million of them in one WordPress site here, five seconds
// to walk). The script has no values in it: the folder and the depth are its arguments.
const SKIP = ["node_modules", ".venv", "venv", "target", "vendor", "uploads", "Library", ".cache", ".Trash"];
// Check the .git entry directly, without listing every file of each project.
// A linked worktree has a .git file. Match hidden projects too.
const DIRECT = `
base=\${1%/}
for d in "$base"/* "$base"/.[!.]* "$base"/..?*; do
  case "\${d##*/}" in .git|${SKIP.join("|")}) continue;; esac
  if [ -e "$d/.git" ] && [ ! -L "$d" ]; then printf '%s/.git\\n' "$d"; fi
done | head -n 80`;
const BELOW = 'find "$1" -maxdepth "$2" \\( -name ' + SKIP.join(" -o -name ") +
  ' \\) -prune -o -name .git -print -prune 2>/dev/null | head -n 80';
// A folder that is not searched: a home folder, or the top of a disk, is too much to read.
// On Windows that is a drive (`C:`), `C:/Users/<name>` or a share (`//server/share`). Compared
// with `/` between the parts, no `/` at the end, in lower case.
const plain = (p) => p.replace(/\\/g, "/").replace(/(.)\/+$/, "$1").toLowerCase();
const tooWide = (dir) => {
  const d = plain(dir);
  return d === "/" || d === "/root" || d === plain(home() ?? "") || /^\/(users|home)\/[^/]+$/.test(d)
    || /^[a-z]:(\/users\/[^/]+)?$/.test(d) || /^\/\/[^/]+(\/[^/]+)?$/.test(d);
};

// The repositories inside `dir` (not `dir` itself), as their top folders, sorted.
function children(dir, text) {
  return text.split("\n").filter((l) => l.endsWith("/.git")).map((l) => l.slice(0, -5)).filter((d) => d && d !== dir).sort();
}

export async function below(dir, on, depth) {
  if (tooWide(dir)) return [];
  try {
    const r = await sh(["-c", depth === 2 ? DIRECT : BELOW, "git-panel", dir, String(depth)], { on, timeout: 10000 });
    return children(dir, r.stdout);
  } catch { return []; }
}

// One trip through the Windows/WSL bridge. If the folder has no checkout, reuse
// the same search for both automatic selection and the repository picker.
// Only the selected checkout needs status and refs. All parameters, including
// the folder, travel as separate arguments. No writes use this snapshot.
export async function inspect(dir, on, depth, selected = true) {
  const args = [dir, depth && !tooWide(dir) ? String(depth) : "0"];
  const reads = selected === "preview" ? [statusArgs] : selected
    ? [statusArgs, refArgs, stashArgs, ["remote"], ["-c", "core.quotepath=false", "worktree", "list", "--porcelain"]] : [];
  // Git uses single NULs between records. Two NULs and a newline frame
  // complete outputs even when a path contains tabs, newlines or quotes.
  const separator = "printf '\\000\\000\\n'";
  const queries = reads.map((flags, i) => {
    const argv = [...READ, ...flags].map(flag => '"${' + args.push(flag) + '}"');
    return `git ${argv.join(" ")}${i === 0 ? " || exit 4" : ""}\n${separator}`;
  });
  const script = `(
${PROBE}
cd -P "$top" || exit 1
${separator}
${queries.join("\n")}
)
code=$?
if [ "$code" = 3 ] && [ "$2" != 0 ]; then ${depth === 2 ? DIRECT : BELOW}; fi
exit "$code"`;
  const result = await sh(["-c", script, "git-inspect", ...args], { on });
  const parts = result.stdout.split("\0\0\n");
  const at = parseProbe({ ...result, stdout: parts[0] }, dir);
  if (!at) return { at: null, inside: children(dir, result.stdout) };
  if (parts.length !== reads.length + 2 || parts.pop() !== "") throw new Error("Incomplete Git output");
  const [, status, refs, stashes, remotes, trees] = parts;
  return { at, status, refs, stashes, remotes, trees };
}

// One local shell per refresh of the strip, even with many repositories.
// Keep paths and flags in argv. The exit code after each status isolates a
// vanished or inaccessible checkout without shifting the other results.
export async function statuses(roots, on) {
  const out = new Map();
  if (!roots.length) return out;
  const flags = [...READ, ...statusArgs];
  const argv = i => '"${' + (i + 1) + '}"';
  const script = `for root in ${roots.map((_, i) => argv(flags.length + i)).join(" ")}; do
  if [ -e "$root/.git" ]; then git -C "$root" ${flags.map((_, i) => argv(i)).join(" ")}; else false; fi
  printf '\\000\\000%d\\n' "$?"
done`;
  const result = await sh(["-c", script, "git-statuses", ...flags, ...roots], { on, timeout: 15000 });
  const parts = result.stdout.split(/\0\0(\d+)\n/);
  roots.forEach((root, i) => {
    if (parts[i * 2 + 1] === "0") out.set(root, parseStatus(parts[i * 2]));
  });
  return out;
}

// The repositories a repository is inside of, the outermost first: at most three.
export async function around(root, on) {
  const out = [];
  let dir = root;
  for (let i = 0; i < 3; i++) {
    const up = dir.slice(0, dir.lastIndexOf("/"));
    if (!up || tooWide(up)) break;
    const r = await exec("git", [...READ, "rev-parse", "--show-toplevel"], { cwd: up, on }).catch(() => null);
    const top = r?.code === 0 ? r.stdout.trim() : "";
    if (!top || top === dir || out.includes(top)) break;
    out.unshift(top);
    dir = top;
  }
  return out;
}

// Check the checkout separately so a stale selection can offer Refresh without
// suggesting it for an operation in progress or an inaccessible checkout.
async function refused(r, git) {
  if (r.op === "clone" || r.op === "init") {
    if (r.op === "init" && await probe(r.root, r.on)) return { error: "This folder already belongs to a repository" };
    return null;
  }
  const at = await probe(r.root, r.on);
  if (!at || at.root !== r.root) return { error: "This checkout changed. Refresh the repository." };
  if (operationActions.has(r.op)) {
    if (!at.state || at.state !== r.operation) return { error: "The operation has changed. Refresh the repository." };
  } else if (at.state && !["stage", "unstage", "fetch", "resolved"].includes(r.op)) {
    return { error: `${at.state} in progress. Resolve or abort it before continuing.` };
  }
  if (["branch", "tag"].includes(r.op) && (!oid(r.at) || !validName(r.name))) return { error: "Invalid name or starting commit" };
  if (r.op === "discard" && !safePath(r.path)) return { error: "Choose a file in this repository" };
  if (r.paths && (!Array.isArray(r.paths) || !r.paths.length || !r.paths.every(safePath))) return { error: "Invalid file selection" };
  if (r.expect) {
    const changed = await guard(r.root, r.on, git, r.expect, false);
    if (changed) return r.op === "branch-delete"
      ? { error: `The branch list changed. Check “${r.name}” before trying again.`, refresh: true }
      : { error: changed };
  }
  // A stash applied over other changes leaves files in conflict with nothing "under way":
  // staging or committing everything would commit the conflict marks.
  if (["commit", "amend", "stage", "unstage"].includes(r.op)) {
    const unmerged = await git(["--literal-pathspecs", "ls-files", "--unmerged", "-z", "--", ...(r.paths ?? [])]);
    if (unmerged.code || unmerged.stdout) return { error: "Resolve merge conflicts individually first" };
  }
  return null;
}

// What git said went wrong, without the hints it adds for someone at a terminal.
function complaint(r, fallback) {
  const lines = `${r.stderr}\n${r.stdout}`.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
  if (lines.some((l) => l.includes("would be overwritten"))) return "Uncommitted changes would be overwritten: commit or stash them first";
  const said = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.find((l) => l.includes("rejected")) ?? lines[0];
  return said ? said.replace(/^(fatal|error): /, "") : fallback;
}

// Stash restores deleted tracked paths. Git can overwrite an untracked or ignored
// replacement at the same path (or with a file/directory collision). An included
// replacement can also collide with the tracked copy when recovering the stash.
function discardCollision(deleted, entries, ignoreCase) {
  const normalize = (path) => ignoreCase ? path.toLowerCase() : path;
  const tracked = new Set(deleted.map(normalize)), parents = new Set();
  for (const path of tracked) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) parents.add(path.slice(0, slash));
  }
  for (const entry of entries.split("\0")) {
    if (!entry.startsWith("? ") && !entry.startsWith("! ")) continue;
    const name = entry.slice(2).replace(/\/$/, ""), path = normalize(name);
    if (tracked.has(path) || parents.has(path)) return name;
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (tracked.has(path.slice(0, slash))) return name;
    }
  }
  return null;
}

// Runs a request. { unmerged: true } asks the panel for a second confirmation.
// Otherwise resolves with { error }, or with {} or { note } (something to say).
export async function perform(r) {
  const at = { cwd: r.root, on: r.on };
  const git = (args) => exec("git", [...READ, ...args], at);
  // A path is that file and no other: without this git reads `*`, `[` and a first `:` in a
  // name as a pattern, and "x*" would be every file that starts with x.
  const write = (args) => exec("git", ["--literal-pathspecs", ...args], { ...at, timeout: LONG });
  // Whole-worktree stashes have no path arguments. With --literal-pathspecs, Git can
  // save untracked files but leave them in the worktree when it cleans up.
  const stash = (args) => exec("git", ["stash", "push", ...args], { ...at, timeout: LONG });
  // A prompt for a password would wait for ever: nobody is there to answer it.
  const net = (args) => sh(["-c", 'export GIT_TERMINAL_PROMPT=0 GIT_EDITOR=:; exec git "$@"', "loopy-git", ...args], { ...at, timeout: LONG });
  const done = (result, fallback, note) => (result.code === 0 ? (note ? { note } : {}) : { error: complaint(result, fallback) });
  try {
    const why = await refused(r, git);
    if (why) return why;
    switch (r.op) {
      case "fetch": return done(await net(["fetch", "--all", "--prune"]), "The fetch failed");
      case "pull": return done(await net(["pull", "--ff-only"]), "The pull failed");
      case "push": return done(await net(["push", ...(r.track ? ["--set-upstream"] : []), "--", r.remote, `refs/heads/${r.branch}:refs/heads/${r.remoteBranch ?? r.branch}`]), "The push failed", "Pushed");
      case "forward": return done(await net(["fetch", "--", r.remote, `refs/heads/${r.remoteBranch}:refs/heads/${r.branch}`]), "It could not be fast-forwarded");
      case "switch": return done(await write(["switch", "--", r.branch]), "The branch could not be switched to");
      case "track": return done(await write(["switch", "--track", "--", r.name]), "The branch could not be switched to");
      case "branch": return done(await write(r.go ? ["switch", "-c", r.name, r.at] : ["branch", "--", r.name, r.at]), "The branch could not be made");
      case "branch-delete": {
        const ref = `refs/heads/${r.name}`, force = r.force === true;
        const tip = r.expect?.refs?.find(([name]) => name === ref)?.[1];
        if (force && !tip) return { error: "Select the branch again before deleting it" };
        const result = force
          ? await write(["branch", "-D", "--", r.name])
          : await sh(["-c", 'LC_ALL=C git --literal-pathspecs branch -d -- "$1"', "git-branch", r.name], { ...at, timeout: LONG });
        if (result.code === 0) return {};
        // Git has no distinct exit code for this refusal. Match its C-locale diagnostic only.
        if (!force && /^error: the branch '.*' is not fully merged\.?$/im.test(result.stderr)) return { unmerged: true };
        // A checkout can open or the branch can disappear after the menu was shown.
        // Check the exact ref again, including after a confirmed force delete fails.
        const state = await git(["for-each-ref", "--format=%(refname) %(objectname) %(if)%(worktreepath)%(then)Y%(end)", ref]);
        if (state.code === 0) {
          const row = state.stdout.split("\n").find(line => line.startsWith(ref + " "));
          const [, sha, checkedOut] = row?.split(" ") ?? [];
          if (!row || (tip && sha !== tip)) return { error: `“${r.name}” changed or was deleted.`, refresh: true };
          if (checkedOut === "Y") return { error: `“${r.name}” is in use. Switch to another branch in that checkout first.`, checkout: r.name };
        }
        return done(result, "The branch could not be deleted");
      }
      case "tag": return done(await write(["tag", "--", r.name, r.at]), "The tag could not be made");
      case "tag-delete": return done(await write(["tag", "-d", "--", r.name]), "The tag could not be deleted");
      case "tag-push": return done(await net(["push", "--", r.remote, `refs/tags/${r.name}:refs/tags/${r.name}`]), "The push failed");
      case "stash": return done(await stash(["--include-untracked", ...(r.message ? ["-m", r.message] : [])]), "Nothing could be stashed");
      case "stash-apply": return done(await write(["stash", "apply", r.ref]), "The stash could not be applied");
      case "stash-pop": return done(await write(["stash", "pop", r.ref]), "The stash could not be applied");
      case "stash-drop": return done(await write(["stash", "drop", r.ref]), "The stash could not be dropped");
      case "stage": return done(await write(r.paths?.length ? ["add", "-A", "--", ...r.paths] : ["add", "-A"]), "It could not be staged");
      case "resolved": {
        if (!safePath(r.path)) return { error: "Invalid merge path" };
        const unmerged = await git(["--literal-pathspecs", "ls-files", "-u", "--", r.path]);
        if (unmerged.code || !unmerged.stdout) return { error: "This conflict is no longer present" };
        const markers = await git(["--literal-pathspecs", "diff", "--check", "--", r.path]);
        if (markers.code) return { error: "Review the file for conflict markers or whitespace errors before staging." };
        return done(await write(["add", "-A", "--", r.path]), "Could not stage the resolution");
      }
      // `reset` and not `restore --staged`: it also works before the first commit.
      case "unstage": return done(await write(["reset", "-q", "--", ...(r.paths ?? ["."])]), "It could not be unstaged");
      case "ignore": {
        if (!safePath(r.path) || /[\r\n]/.test(r.path) || r.path === ".gitignore") return { error: "Choose an untracked file" };
        const fresh = await git(["--literal-pathspecs", "ls-files", "-z", "--others", "--exclude-standard", "--", r.path]);
        if (fresh.code || fresh.stdout !== r.path + "\0") return { error: "The untracked file changed. Refresh the list." };
        // Anchor at the repository root. Brackets, wildcards, spaces and
        // backslashes in the filename have no pattern meaning here.
        const rule = "/" + r.path.replace(/[\\*?\[\] ]/g, "\\$&");
        const append = `
          if [ -L .gitignore ] || { [ -e .gitignore ] && ! [ -f .gitignore ]; }; then exit 2; fi
          if [ -s .gitignore ] && [ -n "$(tail -c 1 .gitignore)" ]; then printf '\\n' >> .gitignore || exit 1; fi
          printf '%s\\n' "$1" >> .gitignore`;
        return done(await sh(["-c", append, "loopy-ignore", rule], at), "Cannot append a rule to .gitignore", "Added to .gitignore");
      }
      case "discard": {
        // Nothing is thrown away: the file's changes become a stash, which can be applied
        // again. All of them, what is staged too: the file is as the last commit has it. Not
        // `--keep-index`, which would leave the staged part: that stash can't be applied
        // again over the staged part without a conflict.
        const result = await write(["stash", "push", "--include-untracked", "-m", `Discarded: ${r.path}`, "--", r.path]);
        return done(result, "It could not be discarded", "Kept as a stash");
      }
      case "discard-all": {
        const untracked = r.includeUntracked === true;
        const statusArgs = ["status", "--porcelain=v2", "-z", "--no-renames"];
        const status = await git([...statusArgs, untracked ? "--untracked-files=normal" : "--untracked-files=no"]);
        if (status.code !== 0) return { error: complaint(status, "The changes could not be checked") };
        if (!status.stdout) return { note: "No changes to discard" };
        const { staged, unstaged } = parseStatus(status.stdout);
        const deleted = [...staged, ...unstaged].filter((file) => file.mark === "D").map((file) => file.path);
        if (deleted.length) {
          const [current, caseSetting] = await Promise.all([
            git([...statusArgs, "--untracked-files=normal", "--ignored=matching"]),
            git(["config", "--type=bool", "--get", "core.ignoreCase"]),
          ]);
          if (current.code !== 0) return { error: complaint(current, "Untracked and ignored files could not be checked") };
          const collision = discardCollision(deleted, current.stdout, caseSetting.stdout.trim() === "true");
          if (collision) return { error: `Restoring a tracked file would overwrite “${collision}”. Move it out of the way first.` };
        }
        const result = await stash([...(untracked ? ["--include-untracked"] : []), "-m", "Discarded: all changes"]);
        return done(result, "The changes could not be discarded", "Kept as a stash");
      }
      case "commit": {
        if (r.all) {
          const staged = await write(["add", "-A"]);
          if (staged.code !== 0) return { error: complaint(staged, "The changes could not be staged") };
        }
        return done(await write(["commit", ...(r.signoff ? ["--signoff"] : []), "-m", r.message]), "The commit failed", "Committed");
      }
      default: return await extraAction(r, { git, write, net, done });
    }
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}
