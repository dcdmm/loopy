// Loopy adaptation of Herdr Power Tools: use Better Icons and respect WSL paths.
// A lazy file browser for the focused pane's folder. A click on a file opens it in the tab's
// editor, a pane beside the terminals (the `file-editor` mod). The file that editor shows is
// highlighted, or the closed folder it is in.
// Each entry has its file type's icon; what its repository ignores is faded, and a folder with
// changes inside has a dot. Right-click an entry for its diff or external apps, to rename it,
// duplicate it or move it to the Trash (menu.js). Create and add files in folders. Right-click
// the header or the room under the list for the project and the folder shown.
// Drag an entry onto a folder, or under the list for the top folder, to move it, or onto a
// terminal to paste its path there: its name follows the pointer (Herdr's own file drag).
// Cmd-click (Ctrl-click off macOS) and Shift-click select several rows (selection.js), and so do
// Shift+↑/↓: a drag, the menu and the delete key then take all of them.
// Files dropped from the desktop, pasted from the clipboard or picked (the menu's "Add Files…") are
// copied in.
// The header's lens opens the Search panel (`project-search`).
// The key command `file-explorer.undo` takes back the last move, rename or Trash (all the items
// of one, when there were several); `file-explorer.copy-path` and
// `file-explorer.copy-relative-path` copy the selected rows' paths; `file-explorer.delete` moves
// them to the Trash, or where there is none, asks and deletes them for good.
// Modified from Herdr's `files` mod (version 0.1.16, Apache-2.0): see NOTICE at the repository root.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, appHome, readTextFile, watchFolder, pickFiles, theme, settings, window, props, layout, openOverlay, notify, nextCommand, keys, checking, run, shared, setShared } from "herdr";
import Menu from "./menu.js";
import Naming from "./naming.js";
import Confirm, { askToDelete } from "./confirm.js";
import { toggle, range, ordered, prune, outermost, landing, plan, steps, undoOf, names } from "./selection.js";
import { fileIcon, followFileIcons, isLight } from "./file-icons.js";
import * as ops from "./ops.js";
import { formatShortcut } from "./shortcut.js";
import { sh } from "./sh.js";
import { FolderWorker } from "./worker.js";
import { currentExcludes } from "./exclude.js";
import { ExcludeDialog } from "./exclude-dialog.js";
import { RuleWatcher } from "./exclude-store.js";
import { scheduleTrash } from "./trash-schedule.js";

const MOD = "file-explorer";
// The mod that shows a file, one pane a tab, and what it reads in shared state (its header).
const EDITOR = "file-editor";
// The Search panel, which its own command shows.
const SEARCH = "project-search";
const CLEAR = "#00000000";
// How far the pointer goes from where it was pressed before the press is a drag, in window
// pixels: where Herdr's own drag begins too.
const DRAG_FROM = 2;
// The header's height with its border: under it, the pointer is over the list. Bare (in the
// sheet, as Herdr 0.1.19 draws its own Files there) it is 32 and has no border.
const HEAD = 43, BARE_HEAD = 32;
// How long the last change can be taken back. The key for it works wherever the keyboard is,
// so one pressed by habit, long after, must find nothing.
const UNDO_FOR = 5 * 60000;
// After a single click on a file, when the tree takes the keyboard back (holdKeys()): Herdr gives
// it to the window as the editor's pane becomes the focused one, on its next draw.
const KEEP_AFTER = [50, 250];
const NONE = new Set();

// Herdr 0.1.21 uses AppKit and the Windows system setting for click counts.
// Both its Linux backends use 400 ms. The mod API exposes the count alone.
async function doubleClickMs(platform) {
  if (platform === "linux") return 400;
  const result = await (platform === "macos"
    ? exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); Math.ceil($.NSEvent.doubleClickInterval * 1000)'], { timeout: 2000 })
    : exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::DoubleClickTime"], { timeout: 2000 })
  ).catch(() => null);
  const ms = Number(result?.stdout);
  return result?.code === 0 && Number.isFinite(ms) && ms > 0 ? ms : 1000;
}

// Whether this mod's block in the layout is inside the `sheet`, where Herdr 0.1.19 draws its own
// Files bare (`props: { bare: true }`). This one takes no new props: views with the same props
// share `localStorage`. One walk of the layout a draw, and only from `render()`.
function inSheet() {
  const walk = (node, inside) => {
    if (!node || typeof node !== "object") return null;
    const here = inside || node.id === "sheet";
    if (node.content?.mod === MOD) return here;
    for (const child of node.children ?? []) {
      const found = walk(child, here);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(layout(), false) === true;
}

// Keep the softer Explorer colors local to Loopy's dark file tree.
const LOOPY_FILES = { foreground: "#cecdcd", git_added: "#77ca92", git_modified: "#e3c28e", git_deleted: "#f48771" };
const added = mark => mark === "A" || mark === "U";
const markColor = (t, mark) => added(mark) ? t.git_added ?? t.ansi2
  : mark === "D" || mark === "!" ? t.git_deleted ?? t.ansi1 : t.git_modified ?? t.blocked;

// A folder of new files stays green as they are staged. Conflicts take priority.
function mix(a, b) {
  if (!a || a === b) return b;
  if (a === "!" || b === "!") return "!";
  return added(a) && added(b) ? "A" : "M";
}

// What went wrong, as a toast's title.
function failed(r) {
  if (r.op === "clip") return "Couldn't copy it to the clipboard";
  if (r.op === "trash") return `Couldn't move it to the ${ops.trashName(ops.under(r.root, r.from))}`;
  if (r.op === "copy") return "Couldn't duplicate it";
  if (r.op === "make") return `Couldn't create the ${r.dir ? "folder" : "file"}`;
  if (r.op === "restore") return "Couldn't put it back";
  if (r.op === "delete") return r.paths?.length > 1 ? "Couldn't delete them" : "Couldn't delete it";
  const what = ops.parent(r.from) === ops.parent(r.to) ? "rename" : "move";
  return r.undo ? `Couldn't undo the ${what}` : `Couldn't ${what} it`;
}

// The same for `k` of the `n` items of a batch (selection.js `steps()`), `r` one of those missed.
function failedMany(r, k, n) {
  const of = `${k} of ${n} items`;
  if (r.op === "trash") return `Couldn't move ${of} to the ${ops.trashName(ops.under(r.root, r.from))}`;
  if (r.op === "restore") return `Couldn't put ${of} back`;
  return r.undo ? `Couldn't move ${of} back` : `Couldn't move ${of}`;
}

// The secondary modifier of a click: Cmd on macOS, Ctrl elsewhere (as GPUI's `secondary`).
const secondary = (m) => Boolean(window()?.platform === "macos" ? m?.platform : m?.control);

// The request that takes `r` back, once it has been done (`done`: what ops.perform said), or null.
function reverse(r, done) {
  if (r.undo) return null;
  if (r.op === "move") {
    if (r.cutStamp && !done.movedStamp) return null;
    return { op: "move", root: r.root, on: r.on, from: r.to, to: r.from, undo: true,
      ...(r.cutStamp ? { cutStamp: done.movedStamp } : {}) };
  }
  if (r.op === "trash" && done.trashed) return { op: "restore", root: r.root, on: r.on, trashed: done.trashed, to: r.from, undo: true };
  return null;
}

// The key bound to an action, when there is one, as Herdr's own labels write it
// ("cmd-z": "⌘Z" on a Mac, "Super Z" elsewhere).
function keyOf(action) {
  const bound = keys().find(k => k.action === action && !k.keys.includes(" "));
  return bound ? formatShortcut(bound.keys, window()?.platform === "macos") : null;
}
// The key bound to undo: said after a drop.
const undoKey = () => keyOf(`${MOD}.undo`);

// A mod pane (the editor) is in no folder: while one has the focus, the panel goes on showing
// the folder of the terminal that had it before, in that tab. With nothing held (a reload of
// the mod empties `held`, and a tab can come back with its mod pane focused) it is the tab's
// first terminal's, else the space's first terminal's. The space's `folder` is the last
// resort: it is where the space was made, often another project.
const held = new Map();
function terminalFolder(space, tab) {
  const all = panes().filter(p => p.terminal && p.cwd), tabs = new Set((space?.tabs ?? []).map(t => t.id));
  return (all.find(p => p.tab === tab) ?? all.find(p => tabs.has(p.tab)))?.cwd ?? null;
}
function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  if (pane?.mod && held.has(pane.tab)) return held.get(pane.tab);
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const at = { cwd: pane?.cwd || f?.cwd || terminalFolder(space, pane?.tab ?? f?.tab) || space?.folder, on, space: space?.id };
  if (pane && !pane.mod) held.set(pane.tab, at);
  return at;
}
const key = () => JSON.stringify(location());
const PER_FOLDER = 500, TOTAL = 5000;
const ROW = 26, BUFFER = 8, TREE_PAD = 5;

// Virtualize the ordinary scroll area. A native virtual list forbids handlers
// on its rows, including the folder-specific external drop targets we need.
function rowWindow(count, scroll, reveal = -1) {
  const height = scroll?.viewport_size()?.height || 36 * ROW;
  const visible = Math.ceil(height / ROW) + 1;
  const top = Math.floor(((scroll?.offset()?.y || 0) - TREE_PAD) / ROW);
  let first = Math.max(0, Math.min(count - visible, top));
  // A reveal can jump to a row that is currently represented by a spacer.
  if (reveal >= 0) first = Math.max(reveal - visible + 1, Math.min(reveal, first));
  const start = Math.max(0, Math.floor(first / BUFFER) * BUFFER - BUFFER);
  const end = Math.min(count, Math.ceil((first + visible) / BUFFER) * BUFFER + BUFFER);
  return { start, end };
}

// Each Windows → WSL process launch is expensive. Read the open tree and a
// small look-ahead in one call. Keep the single-directory path for remote
// machines, drag/drop conflict checks and machines without Python.
let scanner, retryScannerAt = 0;
async function scanTree(context, paths, worker, cx, current) {
  const { cwd: root, on } = context;
  if (on || window()?.platform !== "windows" || Date.now() < retryScannerAt) return null;
  const wsl = settings()?.wsl;
  try {
    scanner ??= await readTextFile(appHome() + "/mods/" + MOD + "/scan.py");
    if (!scanner || !current()) return null;
    const command = wsl ? "python3" : "py";
    const args = ["-I", "-B", "-S", "-c", scanner, "--exclude", context.exclude.argument];
    if (!wsl) args.unshift("-3");
    let batch = await worker?.read(command, args, root, paths, cx);
    if (!batch) {
      if (!current()) return null;
      const r = await exec(command, [...args, root, JSON.stringify(paths)], { timeout: 10000 });
      if (r.code === 127) retryScannerAt = Date.now() + 60000;
      if (r.code !== 0) return null;
      batch = JSON.parse(r.stdout);
    }
    const { listing, ahead } = batch;
    const decode = ([path, rows]) => [path, rows.map(([name, kind]) => ({ name, dir: kind !== "f", gitMarker: kind === "g" }))];
    return { listing: listing.map(decode), ahead: ahead.map(decode) };
  } catch {
    retryScannerAt = Date.now() + 60000;
    return null;
  }
}

// Keep raw listings separate from the visible tree's 5,000 entry limit.
function remember(context, path, entries) {
  const cache = context.cache;
  cache.delete(path);
  cache.set(path, { entries, at: Date.now() });
  while (cache.size > 48) cache.delete(cache.keys().next().value);
}

// The raw listing also serves drop conflict checks. Apply rules only to tree rows.
async function directory(path, on, limit) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
      & { param($p)
        @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First ${limit} | ForEach-Object {
          $dir = $_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))
          @{ name=$_.Name; dir=$dir; gitMarker=($dir -and (Test-Path -LiteralPath (Join-Path $_.FullName '.git'))) }
        }) | ConvertTo-Json -Compress
      } '${path.replace(/['‘’‚‛]/g, "$&$&")}'`;
    const r = await exec("powershell", ["-NoProfile", "-Command", script], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = `n=0
    for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do
      [ -e "$p" ] || [ -L "$p" ] || continue
      name=\${p##*/}
      [ "$name" = .git ] && continue
      kind=f
      if [ -d "$p" ]; then
        kind=d
        if [ -d "$p/.git" ] || [ -f "$p/.git" ]; then kind=g; fi
      fi
      printf "%s\\0%s\\0" "$kind" "$name"
      n=$((n+1)); [ "$n" -ge ${limit} ] && break
    done
    test -d "$1"`;
  let r;
  try { r = await sh(["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] !== "f", gitMarker: fields[i] === "g" });
  return out;
}

async function gitRoot(cwd, on, atRoot = false) {
  const args = ["rev-parse", "--show-toplevel"];
  if (atRoot) args.push("--show-prefix");
  const r = await exec("git", args, { cwd, on }).catch(() => null);
  if (r?.code !== 0) return null;
  // Check for an empty prefix: a directory with a stray .git can resolve to its parent repo.
  const end = atRoot ? /\r?\n\r?\n$/ : /\r?\n$/;
  return end.test(r.stdout) ? r.stdout.replace(end, "") : null;
}

// One git scan of a repository at a time, shared by every copy of this panel (as Herdr's own
// Files and Changes share theirs, from 0.1.18). A scan that took long is reused for longer: a
// folder watch waits until `watchAt`, a poll until `pollAt`. While the window isn't active none
// starts, unless `allowInactive`.
// The key is this mod's own: its scan lists what git ignores too (`--ignored=matching`), which
// Herdr's (`herdr.repoStatus.v2`) doesn't. Made once, and found again after a reload.
const scans = globalThis[Symbol.for("file-explorer.repoStatus.v1")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would see it.
          // An ignored folder is listed alone ("!! node_modules/"), not file by file.
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

// The shared Git scan belongs to the checkout. Each tree applies its own
// relative exclusions before counting badges or propagating folder colors.
function gitMarks(status, root, checkout = root, context) {
  const marks = {}, changed = {}, ignored = new Set();
  const cwd = context?.cwd ?? root;
  let marked = 0, rootMark, prefix = "", subtree = "", fold = false;
  if (root !== cwd) {
    fold = !context.on && window()?.platform === "windows" && !settings()?.wsl;
    const dir = ops.under(fold ? windowsPath(cwd) : cwd, "");
    const repo = ops.under(fold ? windowsPath(root) : root, "");
    if (dir.startsWith(repo)) subtree = dir.slice(repo.length);
    else if (repo.startsWith(dir)) prefix = ops.under(root, "").slice(ops.under(cwd, "").length);
  }
  const text = status?.code === 0 ? status.stdout : "";
  // Walk the NUL records without allocating an array for every generated file.
  let hidden = "";
  for (let start = 0, end; start < text.length; start = end + 1) {
    end = text.indexOf("\0", start);
    if (end < 0) end = text.length;
    if (end - start < 4) continue;
    const xy = text.slice(start, start + 2);
    if (xy === "!!" ? ignored.size >= TOTAL : marked >= TOTAL) continue;
    const relative = text.slice(start + 3, end);
    if (subtree) {
      const name = fold ? relative.toLowerCase() : relative;
      if (!name.startsWith(subtree)) {
        if (xy === "!!" && name.endsWith("/") && subtree.startsWith(name)) ignored.add(cwd);
        continue;
      }
    }
    const shown = prefix + relative.slice(subtree.length);
    if (hidden && shown.startsWith(hidden)) continue;
    if (context?.exclude?.matches(shown)) {
      const slash = shown.lastIndexOf("/");
      if (slash > 0 && context.exclude.matches(shown.slice(0, slash))) hidden = shown.slice(0, slash + 1);
      continue;
    }
    const path = shown ? ops.under(cwd, shown) : cwd;
    if (xy === "!!") ignored.add(path.replace(/\/$/, ""));
    else {
      marked++;
      // Match Source Control: U is untracked, ! is an unmerged index entry.
      // Show the working change first when it differs from the staged one.
      const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
      const staged = xy[1] === " ", code = staged ? xy[0] : xy[1];
      const mark = conflict ? "!" : xy === "??" ? "U" : code === "A" || code === "D" ? code : "M";
      marks[path] = { mark, path: relative, group: staged ? "staged" : "unstaged", newFile: xy === "??" || xy.includes("A") };
      rootMark = mix(rootMark, mark);
      for (let dir = ops.parent(path); dir.length > root.length; dir = ops.parent(dir)) changed[dir] = mix(changed[dir], mark);
    }
  }
  return { root, checkout, marks, changed, ignored, rootMark };
}

const EMPTY_GIT = gitMarks(null);
const SAVES = Symbol.for("loopy.fileSaves.v1");
const GIT_UPDATES = ["loopy-git.status", "loopy-git.index-changed"];
const INDEX_ONLY = new Set(["stage", "unstage", "commit", "amend", "undo", "resolved"]);
const windowsPath = path => path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//")
  .replace(/^\/\/\?\//, "").toLowerCase();

// Windows reports Herdr's atomic replace as a temporary file plus its destination.
// Only consume that exact pair once. A delete, a second external write, or a
// batch containing anything else must still reach the normal directory watcher.
function editorWrite(context, paths) {
  const saves = globalThis[SAVES];
  if (!saves?.length || paths.length !== 2 || window()?.platform !== "windows" || settings()?.wsl) return false;
  const [a, b] = paths.map(windowsPath);
  if (ops.parent(a) !== ops.parent(b)) return false;
  const temp = /\/\.herdr-app-write-\d+$/;
  const target = temp.test(a) ? b : temp.test(b) ? a : null;
  if (!target || temp.test(target)) return false;
  const now = Date.now();
  for (let i = saves.length - 1; i >= 0; i--) {
    const save = saves[i];
    if (now - save.at > 500) break;
    if (save.on || windowsPath(save.path) !== target) continue;
    const seen = context.seenWrites ??= new WeakSet();
    if (save.created || seen.has(save)) break;
    seen.add(save);
    return true;
  }
  return false;
}

// A paste can generate a watch batch before its process has returned.
// Match only the selected paths and our sibling staging files. A root
// overflow, unrelated path or mixed batch still takes the normal watch.
const PASTE_TEMP = /^\.loopy-paste-[a-f0-9]{32}\.tmp$/i;
function importScope(root, to, names) {
  const fold = window()?.platform === "windows" && !settings()?.wsl;
  const normalize = fold ? windowsPath : path => path;
  const prefix = normalize(to ? ops.under(root, to) : root).replace(/\/+$/, "") + "/";
  const selected = names && new Set(names.map(normalize));
  return { to, matches(paths) {
    return paths.every(raw => {
      const path = normalize(raw);
      if (!path.startsWith(prefix)) return false;
      const name = path.slice(prefix.length);
      if (PASTE_TEMP.test(name)) return true;
      if (!selected) return /^image(?:-\d+)?\.png$/.test(name);
      return selected.has(name) || /^\.loopy-copy\.[a-zA-Z0-9]{10}(?:\/|$)/.test(name);
    });
  } };
}

// Compare display paths (possibly aliases), but run Git in the actual checkout.
function saveTargets(files, saves) {
  const windows = !files.on && window()?.platform === "windows" && !settings()?.wsl;
  const normalize = windows ? windowsPath : path => path;
  const prefix = dir => normalize(dir).replace(/\/+$/, "") + "/";
  const root = prefix(files.root);
  const targets = new Map();
  for (const save of saves) {
    if (save.on !== (files.on ?? null)) continue;
    const path = normalize(save.path);
    if (!path.startsWith(root)) continue;
    if (save.created) return null; // Recreating a deleted file also changes the directory listing.
    let folder = "", git = files.git;
    for (const [child, nested] of files.nestedGit) {
      if (child.length > folder.length && files.folders.has(child) && path.startsWith(prefix(nested.root))) {
        folder = child;
        git = nested;
      }
    }
    if (git.checkout) targets.set(folder, { git, after: save.at + 1 });
  }
  return targets;
}

export default class Files extends View {
  init(_props, cx) {
    // Opened by itself as a popup or a dialog: the menu, the name prompt, the delete question.
    const p = props();
    const Other = p?.exclude ? ExcludeDialog : p?.menu ? Menu : p?.naming ? Naming : p?.confirm ? Confirm : null;
    if (Other) {
      this.other = new Other();
      this.other.init(cx);
      return;
    }
    this.handle = cx.focus_handle();
    this.inLayout = !p?.overlay;
    this.worker = new FolderWorker();
    this.scroll = ScrollHandle.new();
    this.tree = [];
    this.cursor = null; // null selects a default row, "" explicitly targets the displayed directory.
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set();
    this.git = EMPTY_GIT;
    this.nestedGit = new Map(); // status for expanded checkouts, by their tree path
    this.inIgnored = false; // the folder shown is itself inside an ignored one
    this.top = null; // the repo's top folder, null outside a repo
    // The entry pressed: { path, name, dir, x, y } (where, in the window). Once the pointer has
    // left that spot it is `moving`; `out`: the pointer is outside the panel now (follow()).
    this.drag = null;
    this.over = null; // where it would land: { dir } (a folder's path, "" for the top), null: nowhere
    this.last = null; // the request that takes back the last move, rename or Trash (a batch, after several), or null
    this.lastAt = 0; // when it was done
    this.turn = 0; // counts the changes begun, so that one ending late doesn't speak for the last
    // The rows selected with Cmd/Ctrl-click, Shift-click or Shift+↑/↓ (paths, as `this.tree`),
    // and where a range begins. Empty: the keyboard's row (`cursor`) is the one acted on.
    this.selection = new Set();
    this.anchor = null;
    this.refresh(cx);
    // Background work: not in a check, which would leave the timer and the loop stranded.
    if (checking()) return;
    this.ruleWatcher = new RuleWatcher();
    this.ruleWatcher.start(cx);
    scheduleTrash(this, cx);
    followFileIcons(this, cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    // Native scrollbar jumps can bypass wheel and mouse events.
    cx.timer.every(60, cx => {
      this.refreshSaved(cx);
      if (this.virtual && window()?.visible !== false) this.syncWindow(cx);
    });
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "undo") this.undo(cx);
        if (command === "focus") { this.handle.focus(); cx.notify(); }
        if (command === "reveal") this.reveal(cx);
        if (command === "copy-path" || command === "copy-relative-path") this.copySelected(cx, command === "copy-relative-path");
        if (command === "delete") this.removeSelected(cx);
      }
    });
  }

  close() {
    this.closed = true;
    this.other?.close?.();
    this.ruleWatcher?.stop();
    this.worker?.stop();
  }

  // Herdr keeps a hidden stack child alive, including its timers. Standalone
  // windows and layouts without a Files block don't have a stack to check.
  shows() {
    if (!this.inLayout) return true;
    const walk = (node, visible) => {
      if (!node) return null;
      const here = visible && !node.hidden;
      if (node.content?.mod === MOD) return here;
      let found = null;
      for (const child of node.children ?? []) {
        const shown = walk(child, here && (node.type !== "stack" || !node.active || node.active === child.id));
        if (shown) return true;
        if (shown === false) found = false;
      }
      return found;
    };
    return walk(layout(), true) !== false;
  }

  // Publish each checkout independently. A delayed background scan must
  // never roll back a newer save, revive a closed folder or change projects.
  publishGit(folder, repo, scan, cx) {
    const previous = folder ? this.nestedGit.get(folder) : this.git;
    if (previous?.checkout !== repo || previous.started >= scan.started || scan.status?.code !== 0) return;
    const next = gitMarks(scan.status, previous.root, repo, this.context);
    next.started = scan.started;
    if (folder) this.nestedGit.set(folder, next);
    else {
      this.git = next;
      this.inIgnored = [...next.ignored].some(path => ops.within(this.context.cwd, path));
    }
    this.rowIndex = null;
    cx.notify();
  }

  // Give saves one independent slot, even while the regular scan is working
  // through other checkouts. Further saves coalesce on the existing tick.
  refreshSaved(cx) {
    const context = this.context, recent = globalThis[SAVES];
    if (!recent?.length || !context?.cwd || context.lastSave === recent.at(-1) || context.saving ||
        (this.loading && !context.gitReady) || this.closed || !this.current(context) || !this.shows()) return;
    const start = context.lastSave ? recent.indexOf(context.lastSave) + 1 : 0;
    const missed = context.lastSave ? !start : recent.length === 64;
    context.lastSave = recent.at(-1);
    const targets = missed ? null : saveTargets(this, recent.slice(start));
    if (!targets) return this.refresh(cx, true);
    this.refreshTargets(targets, cx);
  }

  // Herdr redraws the visible tree on a Git message. Keep a separate cursor
  // per channel so a hunk and a panel operation cannot cancel one another.
  syncGit(cx) {
    const context = this.context;
    if (!context?.cwd || context.saving || this.closed) return;
    let targets;
    let list = false;
    for (const key of GIT_UPDATES) {
      const update = shared(key);
      if (!update?.root || !update.at || update.at === context.updates?.get(key)) continue;
      if (!this.shows() || !this.current(context)) return;
      (context.updates ??= new Map()).set(key, update.at);
      if ((update.on ?? null) !== (context.on ?? null)) continue;
      const normalize = !context.on && window()?.platform === "windows" && !settings()?.wsl ? windowsPath : path => path;
      const root = normalize(update.root), cwd = normalize(context.cwd);
      if ((update.op === "clone" || update.op === "init") && ops.within(root, cwd)) list = true;
      if (!context.gitReady && (ops.within(cwd, root) || ops.within(root, cwd))) list = true;
      for (const [folder, git] of [["", this.git], ...this.nestedGit]) {
        if (!git.checkout || (normalize(git.checkout) !== root && normalize(git.root) !== root)) continue;
        if (!INDEX_ONLY.has(update.op)) list = true;
        else (targets ??= new Map()).set(folder, { git, after: Math.max(targets.get(folder)?.after ?? 0, update.at + 1) });
      }
    }
    if (list) this.refresh(cx, true);
    else if (targets) this.refreshTargets(targets, cx);
  }

  refreshTargets(targets, cx) {
    if (!targets.size) return;
    const context = this.context;
    const generation = context.generation;
    const current = () => !this.closed && context.generation === generation && this.context === context;
    context.saving = true;
    cx.spawn(async cx => {
      try {
        for (const [folder, { git, after }] of targets) {
          const request = { after, urgent: true, allowInactive: true };
          // A shared scan may already have been running when the save landed.
          let scan = await repoStatus(git.checkout, context.on, request, cx, current);
          if (scan && scan.started < after && current()) {
            scan = await repoStatus(git.checkout, context.on, request, cx, current);
          }
          if (!scan || !current() || !this.current(context)) return;
          this.publishGit(folder, git.checkout, scan, cx);
        }
      } finally {
        this.finishRefresh(context, cx, true);
      }
    });
  }

  // Only screenshots have a known file type before the directory read.
  // Show them immediately, including when the target was folded.
  refreshImported(to, names, cx, image = false) {
    const context = this.context;
    context.importing = null;
    if (!names.length) return;
    if (to) this.folders.add(to);
    const cached = context.cache?.get(to);
    if ((image || cached) && !this.entries.has(to)) this.publish(to, cached?.entries ?? []);
    if (image) this.made(to ? to + "/" + names[0] : names[0], false);
    cx.notify();
    // Importing .git itself can change which repository owns the tree.
    if (!context.gitReady || names.some(name => name.toLowerCase() === ".git"))
      return this.refresh(cx, true);
    context.imported = { ...importScope(this.root, to, names), image, until: Date.now() + 750 };
    this.queueImported(to, cx);
  }

  queueImported(to, cx) {
    const context = this.context;
    context.cache.delete(to);
    (context.importQueue ??= new Map()).set(to, Date.now());
    this.flushImports(cx);
  }

  // Serialize listings with polls, Git updates and autosaves. Multiple
  // completions in one folder need only the latest listing and status.
  flushImports(cx) {
    const context = this.context;
    if (!context.importQueue?.size || this.loading || context.saving || this.closed || !this.current(context)) return;
    const pending = context.importQueue;
    context.importQueue = null;
    const saves = [];
    for (const [path, at] of pending) {
      // Re-opening a folded checkout restores its verified root without
      // probing every sibling. saveTargets selects the deepest checkout.
      if (path && this.folders.has(path) && !this.nestedGit.has(path)) {
        const repo = this.entry(path)?.repo;
        if (repo) this.nestedGit.set(path, gitMarks(null, ops.under(this.root, path), repo));
      }
      saves.push({ path: ops.under(this.root, path ? path + "/" : ""), on: this.on ?? null, at });
    }
    this.loading = true;
    this.refreshTargets(saveTargets(this, saves), cx);
    cx.spawn(async cx => {
      try { await this.loadFolders([...pending.keys()], context, cx); }
      catch { if (this.current(context)) context.catchUp = true; }
      finally { this.finishRefresh(context, cx); cx.notify(); }
    });
  }

  finishRefresh(context, cx, saved = false) {
    if (this.context !== context || this.closed) return;
    if (saved) context.saving = false;
    else this.loading = false;
    if (this.again && !this.loading && !context.saving) {
      const forced = this.again === "force";
      this.again = false;
      this.refresh(cx, forced);
    } else this.flushImports(cx);
  }

  // Refreshes when it is time to: the window came back to the front after something changed,
  // the folder changed and the last scan's wait is over, or the poll is due. Never while the
  // window isn't active, or while a load runs.
  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (active) this.syncGit(cx);
    if (!active || this.loading || context.saving) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  // Watches the folder shown (here only), for as long as it is shown: the watch is the
  // context's, and cancelled when another folder is shown.
  watchRoot(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          // A cancelled watch answers with nothing.
          if (paths.length && context.watch === watch && this.current(context)) {
            if (editorWrite(context, paths)) continue;
            if (context.importing?.matches(paths)) {
              context.importing.changed = true;
              continue;
            }
            // A late notification could also be a delete or an external
            // edit. Re-read that folder instead of swallowing the event.
            const recent = context.imported;
            if (recent && Date.now() > recent.until) context.imported = null;
            else if (recent?.matches(paths)) {
              // Recognize one paired screenshot rename, just as for an
              // editor save. A single target event can mean deletion.
              if (recent.image && paths.length === 2 && paths.filter(path => PASTE_TEMP.test(ops.base(path.replace(/\\/g, "/")))).length === 1)
                recent.image = false;
              else this.queueImported(recent.to, cx);
              continue;
            }
            context.cache.clear();
            context.dirtyAt = Date.now() + 1;
            if (paths.some(path => /(^|[\\/])\.git[\\/]?$/.test(path))) context.recheckAt = context.dirtyAt;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  publish(path, entries) {
    this.rowIndex = null;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    const rows = entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)));
    // Keep existing repo badges while their markers are being checked again.
    const previous = this.entries.get(path);
    if (previous) {
      const repos = new Map(previous.filter(e => e.repo).map(e => [e.name, e]));
      for (const row of rows) if (row.gitMarker && repos.has(row.name)) {
        const prior = repos.get(row.name);
        row.repo = prior.repo;
        row.verifiedAt = prior.verifiedAt;
      }
    }
    this.entries.set(path, rows.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  async loadFolders(paths, context, cx) {
    const { on, cwd: root, generation, dirtyAt, imported } = context;
    const current = () => !this.closed && context.generation === generation && this.current(context);
    const batch = await scanTree(context, paths, this.worker, cx, current);
    if (!current()) return;
    const markers = [];
    const show = (path, entries, partial = false) => {
      if (path && !this.folders.has(path)) return;
      // Also guard a pending expand that started before the import.
      if (context.importQueue?.has(path) || (context.imported !== imported && context.imported?.to === path)) return;
      this.publish(path, entries);
      const rows = this.entries.get(path);
      // A batch can stop part way through a directory at the overall tree limit.
      // Only reuse full listings or those with the 501st truncation marker.
      if (path && !partial && context.dirtyAt === dirtyAt && (entries.length === rows.length || entries.length > PER_FOLDER)) {
        remember(context, path, entries);
      }
      // Recheck accepted roots periodically even on machines without a watch.
      // A failed probe is never cached: a marker can become valid at any time.
      const oldest = Math.max(context.recheckAt ?? 0, Date.now() - 60000);
      for (const entry of rows) {
        if (entry.gitMarker && !(entry.repo && entry.verifiedAt >= oldest)) markers.push([path, entry]);
      }
    };
    if (batch) {
      for (const [path, entries] of batch.ahead) {
        if (context.dirtyAt === dirtyAt && !this.folders.has(path)) remember(context, path, entries);
      }
      for (const [path, entries] of batch.listing) show(path, entries);
      cx.notify();
    } else {
      for (const path of paths) {
        if (path && !this.folders.has(path)) continue;
        // A wildcard can hide hundreds of entries. Only extend the fallback
        // read if exclusions exhausted the first batch of visible results.
        const folder = path ? ops.under(root, path) : root;
        for (const limit of [PER_FOLDER + 65, TOTAL + 1]) {
          const entries = await this.listFolder(folder, on, limit);
          if (!current()) return;
          const visible = entries.filter(e => !context.exclude.matches(path ? path + "/" + e.name : e.name));
          const partial = entries.length >= limit && visible.length <= PER_FOLDER;
          if (partial && limit <= TOTAL) continue;
          if (partial) this.limited = true;
          show(path, visible, partial);
          break;
        }
        cx.notify();
      }
    }
    // Paint file names first. A slow nested checkout must not hold up its siblings.
    const verify = async () => {
      while (markers.length && current()) {
        if (!this.shows()) { context.catchUp = true; return; }
        const [path, entry] = markers.pop();
        if (path && !this.folders.has(path)) continue;
        const folder = path ? ops.under(root, path) : root;
        const started = Date.now();
        const repo = await gitRoot(ops.under(folder, entry.name), on, true);
        if (!current()) return;
        entry.repo = repo;
        entry.verifiedAt = started;
        this.rowIndex = null;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, markers.length) }, verify));
  }

  listFolder(path, on, limit = PER_FOLDER + 2) {
    return directory(path, on, limit);
  }

  entry(path) {
    const name = ops.base(path);
    return this.entries.get(ops.parent(path))?.find(entry => entry.name === name);
  }

  // `force`: this panel just changed a file (act(), bring()). The scan is then made after the
  // change, also while the window isn't active.
  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting || force) this.rowIndex = null;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders });
        this.worker?.stop();
        // At most 64 folders can have a watch waiting: the one no longer shown lets go.
        this.context.watch?.pending?.cancel();
      }
      this.cursor = this.scrollTo = null;
      const saved = this.saved.get(next);
      const exclude = currentExcludes(null, on);
      this.context = { key: next, cwd, on, exclude, dirtyAt: 0, cache: new Map(), generation: 0,
        updates: new Map(GIT_UPDATES.map(key => [key, shared(key)?.at])),
        lastSave: globalThis[SAVES]?.at(-1) };
      this.root = cwd; this.on = on; this.entries = new Map();
      this.folders = new Set([...(saved?.folders ?? [])].filter(path => !exclude.matches(path)));
      this.pending = new Set(); this.git = EMPTY_GIT; this.nestedGit = new Map(); this.error = null; this.limited = false;
      this.inIgnored = false; this.top = null; this.drag = null; this.over = null;
      // What undo takes back, and what was selected, are of the folder that was shown.
      // A system clipboard write survives a project switch. Forget the old
      // destination and move intent, but serialize new pastes behind the write.
      if (this.writing) {
        if (this.cut) this.writing.copyOnly = true;
        if (this.writing.next) this.writing.superseded = true;
        this.writing.next = this.writing.paste = null;
      }
      this.last = this.cut = null;
      this.turn++;
      this.selection = new Set(); this.anchor = null;
      this.loading = false; this.again = false;
    }
    const context = this.context;
    const now = Date.now();
    if (force) {
      context.cache.clear();
      context.recheckAt = now;
      if (this.loading || context.saving) context.generation++; // Discard reads that predate a move or rename.
    }
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    // A change that lands while a load runs (a move just made) is read by one more load, forced
    // if any of the asks was.
    if (this.loading || context.saving) { this.again = this.again === "force" || force ? "force" : true; return; }
    if (!force && !this.shows()) {
      if (visiting) context.catchUp = true;
      return;
    }
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    // The scan, the watch and the git calls run for real: not in a check.
    if (checking()) return;
    this.loading = true;
    const generation = ++context.generation;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watchRoot(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        const top = gitRoot(cwd, on);
        await this.loadFolders(["", ...this.folders], context, cx);
        const root = await top;
        if (generation !== context.generation || !this.current(context)) return;
        const repos = new Map();
        if (root) repos.set("", root);
        for (const path of this.folders) {
          const repo = this.entry(path)?.repo;
          if (repo) repos.set(path, repo);
        }
        this.top = root;
        if ((this.git.checkout ?? null) !== root) {
          this.git = root ? gitMarks(null, root) : EMPTY_GIT;
          this.inIgnored = false;
        }
        for (const [path, git] of this.nestedGit) {
          if (repos.get(path) !== git.checkout) this.nestedGit.delete(path);
        }
        for (const [path, repo] of repos) {
          if (path && !this.nestedGit.has(path)) this.nestedGit.set(path, gitMarks(null, ops.under(cwd, path), repo));
        }
        this.rowIndex = null;
        context.gitReady = true;
        let watchAt = Infinity, pollAt = Infinity, deferredWatchAt = Infinity;
        let covered = dirtyAtListing;
        const current = () => !this.closed && generation === context.generation && this.context === context;
        // Two workers bound the number of child processes even for a home
        // directory full of repositories. Leave room for a save during a poll.
        const queue = repos.entries();
        const scanNext = async () => {
          for (const [path, repo] of queue) {
            if (!current() || !this.current(context)) return;
            if (!force && !this.shows()) { context.catchUp = true; return; }
            if (path && !this.folders.has(path)) continue;
            const opened = context.opened?.get(path);
            const options = opened ? { ...request, urgent: true, after: Math.max(opened, request.after) } : request;
            const scan = await repoStatus(repo, on, options, cx, current);
            if (!current() || !this.current(context)) return;
            if (!scan) { context.catchUp = true; return; }
            const { started } = scan;
            pollAt = Math.min(pollAt, scan.pollAt);
            watchAt = Math.min(watchAt, scan.watchAt);
            covered = Math.min(covered, started);
            if (dirtyAtListing > started) deferredWatchAt = Math.min(deferredWatchAt, scan.watchAt);
            // A shared scan may have started before the change.
            if (options.urgent && options.after > started) { context.catchUp = true; continue; }
            if (opened && context.opened.get(path) === opened) context.opened.delete(path);
            if (path && scan.status?.code !== 0) {
              const entry = this.entry(path);
              if (entry) entry.verifiedAt = undefined;
            }
            this.publishGit(path, repo, scan, cx);
          }
        };
        await Promise.all(Array.from({ length: Math.min(2, repos.size) }, scanNext));
        if (!current() || !this.current(context)) return;
        // Retry a watch that reused an older scan when that repository's cooldown ends.
        context.watchAt = Number.isFinite(deferredWatchAt) ? deferredWatchAt : Number.isFinite(watchAt) ? watchAt : Date.now();
        context.pollAt = Number.isFinite(pollAt) ? pollAt : Date.now() + 10000;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        this.finishRefresh(context, cx);
        cx.notify();
      }
    });
  }

  // Never infer an item from the initial keyboard cursor or active editor.
  backgroundMenu(shift) {
    const selected = this.selection?.size ? ordered(this.tree, this.selection)
      : this.anchor && this.anchor === this.cursor && this.handle.is_focused() && this.tree.includes(this.cursor)
        ? [this.cursor] : [];
    this.menu(selected.length ? { selected } : null, shift);
  }

  // A background click targets the folder shown. A row can belong to a nested checkout.
  menu(entry, shift = false) {
    this.pendingPreview = null;
    this.opens = (this.opens ?? 0) + 1; // Pending preview focus timers must not steal popup keys.
    if (!this.root) return;
    const project = this.top ?? this.root;
    const paths = entry?.paths ?? entry?.selected;
    // Reuse the flattened tree on large selections instead of searching
    // every sibling list again for both attachments and file operations.
    let directories;
    if (paths) {
      directories = new Set();
      if (this.rowIndex && paths.length > 32) {
        const selected = new Set(paths);
        for (const row of this.rowIndex) if (row.entry.dir && selected.has(row.path)) directories.add(row.path);
      } else {
        for (const path of paths) if (this.entry(path)?.dir) directories.add(path);
      }
    }
    const m = {
      root: this.root, on: this.on, path: entry?.path ?? null, dir: Boolean(entry?.dir), shift,
      transfer: Boolean(this.writing || this.cut),
      project, repo: entry?.repo ?? this.top, tab: focused()?.tab ?? null, diff: entry?.diff ?? null, history: entry?.history ?? null,
      // Keep every selected path for text copies, but move a folder with its children only once.
      ...(paths ? {
        [entry.selected ? "selected" : "paths"]: paths,
        directories: [...directories],
        selection: outermost(paths).map(path => ({ path, dir: directories.has(path) })),
      } : {}),
    };
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: MOD, kind: "popup", width: 236, height: 620, props: { menu: m } });
  }

  // Runs what the menu, a dialog, a drop or a key asked for (ops.js), then shows what became of
  // it. A request for several items (several moves, several to the Trash, a batch to take back)
  // is run one item at a time (selection.js `steps()`), and undo takes all of it back at once.
  act(r, cx) {
    if (this.writing && ["clip", "cut", "copy-path", "paste"].includes(r.op)) {
      if (r.op === "paste") this.writing.paste = r;
      else {
        // A newer copy/cut supersedes both the old intent and its queued paste.
        this.cut = null;
        this.writing.next = r;
        this.writing.paste = null;
      }
      return;
    }
    if (r.op === "copy-path") {
      if (r.root !== this.root || (r.on ?? null) !== (this.on ?? null)) return;
      this.cut = null;
      ops.copyPaths(cx, r.root, r.paths, r.relative);
      cx.notify();
      return;
    }
    if (r.op === "clip" || r.op === "cut") return this.writeFiles(r, cx);
    const quiet = r.op === "open";
    // One change at a time: one begun while another runs could act on a name the first is
    // about to change, and the editor would hear of the two out of order (tellEditor() tells it
    // of a batch's moves once they are all done).
    if (!quiet && this.changing) return notify({ title: "Still busy", body: "Wait for the last change in Files to finish" });
    if (r.op === "add" || r.op === "paste" || r.op === "pick") return this.bring(r, cx);
    // While a change runs there is nothing to take back: not the one before it either, which
    // is no longer the last. If it fails, and nothing else began meanwhile, that one is again.
    const before = this.last, turn = quiet ? this.turn : ++this.turn;
    if (!quiet) { this.last = null; this.changing = true; }
    const list = steps(r);
    cx.spawn(async cx => {
      try { await this.runSteps(r, list, quiet, before, turn, cx); }
      finally { if (!quiet) this.changing = false; }
    });
  }

  // act()'s work, one step after another.
  async runSteps(r, list, quiet, before, turn, cx) {
    const done = [], missed = [];
    for (const step of list) {
      const result = await ops.perform(step);
      if (result.error) { missed.push({ step, result }); continue; }
      done.push({ step, result });
      if (quiet) continue;
      if (step.root === this.root && (step.on ?? null) === (this.on ?? null)) {
        if (step.op === "move") {
          this.moved(step.from, step.to);
          if (step.cutStamp && ops.parent(step.to)) this.folders.add(ops.parent(step.to));
        } else if (step.op === "trash") this.gone(step.from);
        else if (step.op === "delete") for (const path of step.paths) this.gone(path);
        else if (step.op === "make") this.made(step.to, Boolean(step.dir));
      }
      if (list.length > 1) cx.notify();
    }
    // The editor goes on with a file it has open under its new name.
    this.tellEditor(done.map(d => d.step).filter(s => s.op === "move"));
    if (missed.length) {
      const { step, result } = missed[0];
      if (list.length === 1) notify({ title: result.title ?? failed(step), body: result.error, level: "error" });
      else notify({ title: failedMany(step, missed.length, list.length), body: `“${ops.base(step.from ?? step.to ?? "")}”: ${result.error}`, level: "error" });
    }
    if (quiet) return cx.notify();
    // Only the last thing done can be taken back: after a duplicate, nothing can.
    if (turn === this.turn) {
      // A name conflict may be resolved outside Files. Retry only the failed
      // restores, with the original undo deadline.
      const retry = missed.map(m => m.step).filter(s => s.undo && s.op === "restore");
      if (retry.length) this.last = retry.length === 1 ? retry[0] : { op: "batch", undo: true, steps: retry };
      else if (done.length) { this.last = undoOf(done, reverse); this.lastAt = Date.now(); }
      // A permanent delete that failed may still have deleted some of its paths: the files
      // changed since the record before it, so that record is not brought back.
      else if (!r.undo && r.op !== "delete") this.last = before;
    }
    if (done.length) {
      const first = done[0].step;
      // A new file is made to be written: it opens in the editor.
      if (first.op === "make" && !first.dir && first.root === this.root && (first.on ?? null) === (this.on ?? null)) this.open(first.to);
      const unverified = done.filter(d => d.step.op === "trash" && !d.result.trashed);
      if (unverified.length) notify({ title: "Undo unavailable for " + names(unverified.map(d => d.step.from)),
        body: "The system did not return a recovery location. Check the trash." });
      const confirmed = done.filter(d => d.step.op !== "trash" || d.result.trashed);
      if (confirmed.length) this.report(confirmed.map(d => d.step), turn === this.turn && Boolean(this.last));
    }
    this.refresh(cx, true);
    cx.notify();
  }

  // Says what a change did (`done`: the steps that worked, all of one kind). A drop and the Trash
  // are easy to do by accident: they say what went where, and the undo key when there is
  // something to take back (`undoable`). An undo says what it did.
  report(done, undoable) {
    const r = done[0], n = done.length, key = undoable ? undoKey() : null;
    const body = (...parts) => [...parts, key && `${key} to undo`].filter(Boolean).join(" · ");
    const where = ops.parent(r.to ?? "") || ops.base(r.root), name = ops.base(r.to ?? "");
    if (r.op === "trash") {
      const trash = ops.trashName(ops.under(r.root, r.from));
      if (n === 1) notify({ title: `Moved “${ops.base(r.from)}” to the ${trash}`, body: body() });
      else notify({ title: `Moved ${n} items to the ${trash}`, body: body(names(done.map(d => d.from))) });
    }
    else if (r.op === "delete") notify(r.paths.length === 1
      ? { title: `Deleted “${ops.base(r.paths[0])}”`, body: "Deleted permanently" }
      : { title: `Deleted ${r.paths.length} items`, body: `${names(r.paths)}, permanently` });
    else if (r.dropped) notify(n === 1 ? { title: `Moved “${name}”`, body: body(`to ${where}`) } : { title: `Moved ${n} items`, body: body(`to ${where}`) });
    else if (r.op === "restore") notify(n === 1 ? { title: `Put “${name}” back`, body: `in ${where}` } : { title: `Put ${n} items back`, body: names(done.map(d => d.to)) });
    else if (r.undo && n > 1) notify({ title: `Moved ${n} items back`, body: names(done.map(d => d.to)) });
    else if (r.undo && ops.parent(r.from) === ops.parent(r.to)) notify({ title: `Renamed “${ops.base(r.from)}” back`, body: `to “${name}”` });
    else if (r.undo) notify({ title: `Moved “${name}” back`, body: `to ${where}` });
  }

  // The editor goes on with a file it has open under its new name: `file-editor.moved`, one
  // record for every move of a request (`moves`), since a later record replaces it. `from` and
  // `to` are the first move's, for an editor that reads only those. All of one request are on
  // one machine. `at` grows, as the editor takes only a newer record.
  tellEditor(moved) {
    if (!moved.length) return;
    const moves = moved.map(r => ({ from: ops.under(r.root, r.from), to: ops.under(r.root, r.to) }));
    this.toldAt = Math.max(Date.now(), (this.toldAt ?? 0) + 1);
    setShared(`${EDITOR}.moved`, { ...moves[0], moves, on: moved[0].on ?? null, at: this.toldAt });
  }

  // Clipboard writes cross the Windows boundary asynchronously. Queue a
  // quick Paste behind the current write so it cannot paste the old files.
  writeFiles(r, cx) {
    const { context, root, on } = this;
    if (!root || r.root !== root || (r.on ?? null) !== (on ?? null) || !ops.canShare(on)) return;
    const cut = r.op === "cut";
    if (cut && window()?.platform !== "windows") return;
    const paths = r.paths ?? [r.from];
    if (!paths.length) return;
    const job = this.writing = {};
    this.cut = cut ? { paths, marked: new Set(paths) } : null;
    const intent = this.cut;
    if (cut) this.handle.focus();
    cx.notify();
    cx.spawn(async cx => {
      let ok = false;
      try {
        if (cut) {
          intent.items = paths.map(path => ({ path, name: ops.base(path), dir: Boolean(this.entry(path)?.dir) }));
          intent.stamps = await ops.cutStamps(root, paths);
          if (this.closed || job.next || (this.cut !== intent && !job.copyOnly)) return;
        }
        const move = cut && !job.copyOnly;
        const result = await ops.perform({ op: "clip", root, on, paths, cut: move });
        if (result.error) throw Error(result.error);
        if (move && !result.cutToken) throw Error("The clipboard could not be verified.");
        ok = true;
        if (this.closed || this.context !== context || this.cut !== intent) return;
        if (cut) intent.token = result.cutToken;
        else notify({ title: paths.length > 1 ? `Copied ${paths.length} items` : `Copied “${ops.base(paths[0])}”`,
          body: `Paste in ${ops.filesApp()}, or in a folder here` });
      } catch (e) {
        if (this.context === context && this.cut === intent) {
          this.cut = null;
          notify({ title: cut ? "Couldn't cut" : "Couldn't copy", body: String(e?.message ?? e), level: "error" });
        }
      } finally {
        if (this.writing === job) this.writing = null;
        if (!this.closed) {
          if (job.next) {
            this.act(job.next, cx);
            if (this.writing) this.writing.paste = job.paste;
          } else if (job.paste && !job.superseded) {
            if (ok) this.act(job.paste, cx);
            else if (this.context !== context)
              notify({ title: "Couldn't paste", body: "Copy did not finish. Copy the files again.", level: "error" });
          }
          cx.notify();
        }
      }
    });
  }

  // Only paths captured by this very panel can move. A file list supplied
  // by another application, even one with the same names, is a copy.
  async pasteCut(cut, r, got, context, cx) {
    const { root, on, to } = r;
    const matches = got.paths.length === cut.paths.length && cut.paths.every((p, i) =>
      ops.slashes(got.paths[i]) === ops.slashes(ops.under(root, p)));
    if (!matches) {
      this.cut = null;
      return notify({ title: "Couldn't move files", body: "The clipboard selection changed. Cut the files again." });
    }
    const { error, moves } = plan(cut.items, to, this.entries.get(to), !settings()?.wsl);
    if (error) return notify({ title: "Couldn't move files", body: error, level: "error" });
    if (!moves.length) { this.cut = null; return; }
    const stamps = await ops.cutStamps(root, cut.paths, moves.map(m => m.to));
    if (this.closed || !this.current(context) || this.cut !== cut) return;
    if (stamps.some((stamp, i) => stamp !== cut.stamps[i])) {
      this.cut = null;
      return notify({ title: "Couldn't move files", body: "The cut selection changed. Cut it again.", level: "error" });
    }
    const byPath = new Map(cut.paths.map((path, i) => [path, stamps[i]]));
    const move = { op: "move", root, on, dropped: true };
    const list = moves.map(m => ({ ...move, ...m, cutStamp: byPath.get(m.from) }));
    const before = this.last;
    this.last = this.cut = null;
    // bring() already holds the change lock. Reuse the drag/drop batch
    // runner, including editor path updates and one undo for the whole move.
    await this.runSteps(move, list, false, before, ++this.turn, cx);
  }

  // Copies files from elsewhere on this computer into the folder `r.to`: the ones dropped from
  // Finder or File Explorer (`r.sources`), the ones on the clipboard ("paste"), or the ones picked
  // in the system's file picker ("pick"). Each keeps its name, and is refused if taken.
  bring(r, cx) {
    if (!ops.canShare(r.on)) return notify({ title: "Only local folders can receive files" });
    if (r.root !== this.root || (r.on ?? null) !== (this.on ?? null)) return;
    this.changing = true;
    const context = this.context;
    cx.spawn(async cx => {
      try { await this.importFiles(r, context, cx); }
      catch (e) { notify({ title: r.op === "paste" ? "Couldn't paste" : "Couldn't copy files", body: String(e?.message ?? e), level: "error" }); }
      finally {
        const interrupted = context.importing;
        context.importing = null;
        this.changing = false;
        if (interrupted?.changed && !this.closed && this.current(context)) this.refresh(cx, true);
        cx.notify();
      }
    });
  }

  async importFiles(r, context, cx) {
    // The active pane can change before render() updates this.root.
    const current = () => !this.closed && this.current(context) && r.root === this.root &&
      (r.on ?? null) === (this.on ?? null);
    if (!current()) return;
    let sources = r.sources ?? [];
    if (r.op === "paste") {
      const cut = this.cut;
      if (context.watch) context.importing = importScope(this.root, r.to);
      const got = await ops.clipboardFiles(r, () => current() && cut === this.cut, cx);
      if (!current() || cut !== this.cut) return;
      if (got.error) return notify({ title: "Couldn't paste", body: got.error, level: "error" });
      if (cut?.token && got.cutToken === cut.token) return this.pasteCut(cut, r, got, context, cx);
      this.cut = null;
      if (got.imageName) {
        this.last = null;
        this.refreshImported(r.to, [got.imageName], cx, true);
        return;
      }
      if (!got.paths.length) return notify({ title: "Nothing to paste", body: window()?.platform === "windows"
        ? "Copy a file or screenshot first." : `Copy files in ${ops.filesApp()} first.` });
      sources = got.paths;
    }
    if (r.op === "pick") {
      // A request is taken while the panel draws: the picker opens once that is over.
      await cx.sleep(0);
      let got;
      try { got = await pickFiles({ prompt: "Add", multiple: true }); }
      catch (e) { return notify({ title: "Couldn't add files", body: String(e?.message ?? e), level: "error" }); }
      // Cancelled.
      if (!got?.length) return;
      sources = got;
    }
    if (r.op !== "paste") {
      const got = await ops.importSources(sources, r.on);
      if (got.error) return notify({ title: "Couldn't add files", body: got.error, level: "error" });
      sources = got.paths;
    }
    // A picker or clipboard request can finish after the project changed.
    if (!current()) return;
    const made = [], missed = [];
    // As in act(): nothing to take back while this runs, nor after it unless it all failed.
    const before = this.last, turn = ++this.turn;
    this.last = null;
    if (context.watch) context.importing = importScope(this.root, r.to, sources.map(path => ops.base(ops.slashes(path))));
    const record = (done, source) => {
      // A file from File Explorer has `\` between its parts: `base` looks for `/`.
      if (done.error) missed.push({ name: ops.base(ops.slashes(source)), error: done.error }); else made.push(done.name);
    };
    if (sources.length > 1 && !r.on && window()?.platform === "windows") {
      const copied = await ops.addBatch(r, sources, current);
      copied.forEach((done, i) => record(done, sources[i]));
    } else {
      for (const source of sources) {
        if (!current()) break;
        record(await ops.perform({ op: "add", root: r.root, on: r.on, to: r.to, source }), source);
      }
    }
    if (!current()) return;
    if (made.length) {
      notify({ title: made.length === 1 ? `Copied “${made[0]}”` : `Copied ${made.length} items`, body: `to ${r.to || ops.base(r.root)}` });
    }
    else if (turn === this.turn) this.last = before;
    if (missed.length) notify({ title: missed.length === 1 ? `Couldn't copy “${missed[0].name}”` : `Couldn't copy ${missed.length} items`, body: missed[0].error, level: "error" });
    if (made.length) this.refreshImported(r.to, made, cx);
    cx.notify();
  }

  // Files dragged in from outside the app were let go over the folder `to`.
  dropped(paths, to, cx) {
    this.drag = null;
    this.over = null;
    if (!this.root || !paths?.length) return;
    this.act({ op: "add", root: this.root, on: this.on, to, sources: paths }, cx);
  }

  // The rows a key acts on: the ones selected, in the order drawn, else the keyboard's row.
  // `outer`: a folder selected with something inside it stands for both (what moves or goes).
  chosen(outer) {
    const picked = this.selection?.size ? ordered(this.tree, this.selection) : [];
    if (picked.length) return outer ? outermost(picked) : picked;
    return this.cursor && this.tree.includes(this.cursor) ? [this.cursor] : [];
  }

  // The keys `file-explorer.copy-path` and `file-explorer.copy-relative-path`: the paths of the
  // rows selected (one a line), else of the keyboard's row, as the menu's Copy Path and Copy
  // Relative Path copy them. They count only while the tree has the keyboard: without it,
  // nothing is copied.
  copySelected(cx, relative) {
    if (!this.root || !this.handle.is_focused()) return;
    const paths = this.chosen(false);
    if (!paths.length) return;
    if (this.cut || this.writing) this.act({ op: "copy-path", root: this.root, on: this.on, paths, relative }, cx);
    else ops.copyPaths(cx, this.root, paths, relative);
  }

  // Plain Delete uses the Trash when available. Every permanent removal
  // goes through the selection check and confirmation dialog.
  removeSelected(cx, permanent = false) {
    if (!this.root || !this.handle.is_focused() || (!this.on && !window()?.platform)) return;
    this.pendingPreview = null;
    const paths = this.chosen(true);
    if (!paths.length) return;
    if (!permanent && ops.canTrash(this.on)) this.act(paths.length === 1
      ? { op: "trash", root: this.root, on: this.on, from: paths[0] }
      : { op: "trash", root: this.root, on: this.on, paths }, cx);
    else askToDelete(this.root, this.on, paths.map(path => ({ path, dir: Boolean(this.entry(path)?.dir) })));
  }

  // Takes back the last move, rename or Trash, once.
  undo(cx) {
    // Kept for later while a change runs, which act() refuses to start beside it.
    if (this.changing) return notify({ title: "Still busy", body: "Wait for the last change in Files to finish" });
    const r = this.last;
    this.last = null;
    if (r && Date.now() - this.lastAt < UNDO_FOR) this.act(r, cx);
  }

  // No drag is under way, whatever was pressed before.
  still(cx) {
    if (!this.drag && !this.over) return;
    this.drag = null;
    this.over = null;
    cx.notify();
  }

  // An entry has a new path: what was open in it stays open, and it shows in its new place
  // at once (the reload that follows only confirms it).
  moved(from, to) {
    if (this.context?.exclude.matches(to)) return this.gone(from);
    this.rowIndex = null;
    const swap = path => path === from ? to : path.startsWith(from + "/") ? to + path.slice(from.length) : path;
    if (this.cursor) this.cursor = swap(this.cursor);
    if (this.anchor) this.anchor = swap(this.anchor);
    if (this.selection?.size) this.selection = new Set([...this.selection].map(swap));
    const entry = this.take(from);
    this.folders = new Set([...this.folders].map(swap));
    this.entries = new Map([...this.entries].map(([path, list]) => [swap(path), list]));
    const list = this.entries.get(ops.parent(to));
    if (entry && list) {
      list.push({ ...entry, name: ops.base(to) });
      list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    }
  }

  // A new entry: the folder it is in opens, so it is seen, and it shows there at once.
  made(path, dir) {
    if (this.context?.exclude.matches(path)) return;
    this.rowIndex = null;
    const into = ops.parent(path), list = this.entries.get(into);
    if (into) this.folders.add(into);
    if (list && !list.some(e => e.name === ops.base(path))) {
      list.push({ name: ops.base(path), dir });
      list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    }
  }

  gone(path) {
    this.rowIndex = null;
    if (this.cursor && ops.within(this.cursor, path)) { this.cursor = ops.parent(path) || null; this.anchor = null; }
    if (this.selection?.size) this.selection = new Set([...this.selection].filter(p => !ops.within(p, path)));
    this.take(path);
    for (const folder of [...this.folders]) if (ops.within(folder, path)) { this.folders.delete(folder); this.entries.delete(folder); }
  }

  // Takes an entry out of its folder's list, and returns it.
  take(path) {
    const list = this.entries.get(ops.parent(path)), at = list?.findIndex(e => e.name === ops.base(path)) ?? -1;
    return at < 0 ? null : list.splice(at, 1)[0];
  }

  // What a press on the row `path` drags: the rows selected when it is one of several, a folder's
  // own contents left out (it takes them with it), else that row alone.
  grab(path, entry) {
    const sel = this.selection ?? NONE;
    const items = sel.size > 1 && sel.has(path)
      ? outermost(ordered(this.tree, sel)).map(p => ({ path: p, name: ops.base(p), dir: Boolean(this.entry(p)?.dir) }))
      : [{ path, name: entry.name, dir: Boolean(entry.dir) }];
    return { path, name: entry.name, dir: entry.dir, items };
  }

  // A left press on a row. Cmd (Ctrl off macOS) adds it to the selection or takes it out, Shift
  // selects the rows from the anchor to it: they only select, the release opens and folds
  // nothing (`select`). A plain press on a row outside the selection selects it alone; on one of
  // several selected it keeps them, for a drag of all of them, and the release of a click (no
  // drag) leaves that row alone. Either way the press begins a drag (see `release()`).
  press(e, path, entry, cx) {
    this.pendingPreview = null; // A held second press must cancel before its release.
    const m = e.modifiers ?? {}, flip = secondary(m), extend = Boolean(m.shift) && !flip;
    const sel = this.selection ?? NONE;
    this.scrollTo = null;
    this.handle.focus();
    this.over = null;
    const at = { x: e.position.x, y: e.position.y };
    if (flip || extend) {
      // A range begins at the anchor while something is selected, else at the keyboard's row.
      const from = sel.size && this.tree.includes(this.anchor) ? this.anchor : this.tree.includes(this.cursor) ? this.cursor : null;
      if (extend) { this.selection = range(this.tree, from, path); this.anchor = from ?? path; }
      else { this.selection = toggle(sel, path, from); this.anchor = this.selection.size ? path : null; }
      this.cursor = path;
      this.drag = this.selection.has(path) ? { ...this.grab(path, entry), ...at, select: true } : null;
    } else {
      if (!(sel.size > 1 && sel.has(path))) this.selection = new Set();
      this.cursor = this.anchor = path;
      this.drag = { ...this.grab(path, entry), ...at };
    }
    cx.notify();
  }

  // Space below the rows, tree padding and empty-list messages share a target.
  // Preserve the clipboard and any cut in progress, but never reuse the previous row.
  pressBackground(cx) {
    this.pendingPreview = null;
    this.opens = (this.opens ?? 0) + 1;
    this.drag = this.over = this.scrollTo = null;
    this.selection = new Set();
    this.anchor = null;
    this.cursor = "";
    this.handle.focus();
    cx.notify();
  }

  // A press outside the rows (for example on the header) ends a stale drag.
  panelPress(e, cx) {
    this.pendingPreview = null;
    const d = this.drag;
    if (d && (d.x !== e.position.x || d.y !== e.position.y)) this.still(cx);
  }

  // A drag is over `dir`. It can land there unless it is where every entry dragged already is,
  // or inside one of them.
  aim(dir, cx) {
    const d = this.drag;
    const next = d && landing(d.items ?? [{ path: d.path, name: d.name, dir: d.dir }], dir) ? dir : null;
    if (next === (this.over?.dir ?? null)) return;
    this.over = next === null ? null : { dir: next };
    cx.notify();
  }

  // The button went up: a drop where the drag was aimed, else a click on what was pressed. A
  // click with Cmd or Shift (`select`) has selected and does nothing more; a plain one leaves the
  // row alone selected (none drawn as selected) and opens or folds it, as it always has.
  release(cx, path, clickCount, alt = false) {
    const d = this.drag, o = this.over;
    this.drag = null;
    this.over = null;
    if (d && o) this.drop(d, o.dir, cx);
    else if (d && !d.moving && d.path === path && !d.select) {
      this.selection = new Set();
      if (d.dir) this.toggle(path, cx);
      else if (alt) this.open(path, false, true);
      else if (this.usesDefaultApp(path)) {
        if (clickCount === 1) this.waitToPreview(path, cx);
        else if (clickCount === 2) {
          this.opens = (this.opens ?? 0) + 1; // Cancel focus callbacks from any earlier editor open.
          this.act({ op: "open", app: "default", path: ops.under(this.root, path), dir: false }, cx);
        }
      } else if (clickCount === 1) this.open(path, true, false, cx);
      else this.open(path);
    }
    cx.notify();
  }

  usesDefaultApp(path) {
    if (!this.root || this.on) return false;
    const extensions = shared("file-explorer.externalExtensions");
    if (!Array.isArray(extensions) || !extensions.length) return false;
    const name = ops.base(path).toLowerCase();
    return extensions.some(ext => typeof ext === "string" && ext.startsWith(".") && name.length > ext.length && name.endsWith(ext));
  }

  waitToPreview(path, cx) {
    const click = this.pendingPreview = { tab: focused()?.tab, context: this.context };
    const start = Date.now();
    if (!this.clickTiming || start >= this.clickTiming.until) {
      this.clickTiming = { ms: doubleClickMs(window()?.platform), until: start + 30000 };
    }
    cx.spawn(async cx => {
      const interval = await this.clickTiming.ms;
      if (this.pendingPreview !== click) return;
      await cx.sleep(Math.max(0, start + interval - Date.now()));
      if (this.pendingPreview !== click) return;
      this.pendingPreview = null;
      if (focused()?.tab === click.tab && this.current(click.context) && this.handle.is_focused()
          && window()?.active !== false && this.cursor === path && this.tree.includes(path)) this.open(path, true, false, cx);
    });
  }

  // What was dragged lands in `dir`, every entry through MOVE, one at a time. Checked first, all
  // of them (selection.js `plan()`): a name taken, two of one name, a folder into itself refuse
  // the whole drop, so it never stops halfway for a reason seen before it began.
  // Several are checked against the folder as it is on disk, listed again: the tree has no
  // listing of a folded folder, and one cut short at PER_FOLDER. One alone is checked by MOVE.
  drop(d, dir, cx) {
    const items = d.items ?? [{ path: d.path, name: d.name, dir: d.dir }];
    const folds = !this.on && ["macos", "windows"].includes(window()?.platform) && !settings()?.wsl;
    const { root, on, context } = this;
    const go = (listing, cx) => {
      const p = plan(items, dir, listing, folds);
      if (p.error) return notify({ title: items.length === 1 ? "Couldn't move it" : `Couldn't move ${items.length} items`, body: p.error, level: "error" });
      if (p.moves.length === 1) this.act({ op: "move", root, on, from: p.moves[0].from, to: p.moves[0].to, dropped: true }, cx);
      else if (p.moves.length) this.act({ op: "move", root, on, moves: p.moves, dropped: true }, cx);
    };
    if (items.length === 1) return go(this.entries.get(dir), cx);
    cx.spawn(async cx => {
      let listing;
      try { listing = await this.listFolder(dir ? ops.under(root, dir) : root, on); }
      catch (e) { return notify({ title: `Couldn't move ${items.length} items`, body: `${dir || "The top folder"} could not be read: ${e}`, level: "error" }); }
      // The panel went on to another folder meanwhile: the drop was for the one it showed.
      if (this.context !== context) return;
      go(listing, cx);
      cx.notify();
    });
  }

  toggle(path, cx) {
    this.rowIndex = null;
    const context = this.context;
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
        this.nestedGit.delete(folder);
        context?.opened?.delete(folder);
      }
    } else {
      this.folders.add(path);
      const cached = context.cache.get(path);
      if (cached) this.publish(path, cached.entries);
      const needsRead = !cached || context.on || Date.now() - cached.at >= 10000 || cached.entries.some(e =>
        (e.gitMarker && e.repo === undefined) || (e.dir && !context.cache.has(path + "/" + e.name)));
      // A refresh already waiting on Git cannot list a newly opened checkout yet.
      const checkout = this.entry(path)?.gitMarker;
      const queued = this.loading || context.saving;
      if (checkout) {
        // A save in a folded checkout need not have updated its shared status.
        (context.opened ??= new Map()).set(path, Date.now() + 1);
        this.refresh(cx);
      }
      if (needsRead && (!checkout || queued) && !this.pending.has(path)) {
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolders([path], context, cx); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // Shows a file in the tab's editor: a pane of the `file-editor` mod, split in beside the
  // focused pane when the tab has none yet. The editor takes the file from shared state.
  // `aside`: on the editor's other side, which it makes when it has one side only. With `cx`
  // (a single click) the keyboard stays in the tree: the editor is asked to `keep` it, and the
  // tree takes it back from the window, where Herdr puts it when the editor's pane becomes the
  // focused one (holdKeys()). Any other open takes the keyboard to the editor, as before.
  open(path, temporary = false, aside = false, cx = null) {
    if (!this.root) return;
    const turn = this.opens = (this.opens ?? 0) + 1;
    ops.openPane(EDITOR, focused()?.tab, { path: ops.under(this.root, path), on: this.on ?? null, temporary, ...(aside ? { aside: true } : {}), ...(cx ? { keep: true } : {}) });
    if (cx) this.holdKeys(turn, cx);
  }

  // After a single click on a file: the keyboard back in the tree, at each of KEEP_AFTER ms after
  // the click, while that click is still the last open and the tab's focused pane is still its
  // editor. A click in the editor's text within those 250 ms would lose the keyboard to the tree.
  holdKeys(turn, cx) {
    const tab = focused()?.tab;
    for (const ms of KEEP_AFTER) cx.timer.after(ms, cx => {
      const f = focused(), editor = panes().find(p => p.pane === f?.pane)?.mod === EDITOR;
      if (turn !== this.opens || f?.tab !== tab || !editor || this.handle.is_focused()) return;
      this.handle.focus();
      cx.notify();
    });
  }

  // The row that stands for the file the tab's editor shows (its `file-editor.shown`): the
  // file's own, or the closed folder it is in, the topmost one. A path under the folder shown,
  // or null: the tab has no editor, the editor no file, or the file is not under this folder.
  activeFile() {
    const tab = focused()?.tab, s = tab ? shared(`${EDITOR}.shown`)?.[tab] : null;
    if (!this.root || typeof s?.path !== "string" || (s.on ?? null) !== (this.on ?? null)) return null;
    const prefix = this.root.replace(/\/+$/, "") + "/";
    if (!s.path.startsWith(prefix)) return null;
    // An editor that went without a word (a crash) left its file behind.
    if (!panes().some(p => p.tab === tab && p.mod === EDITOR)) return null;
    return s.path.slice(prefix.length);
  }

  shown(path) {
    if (!path) return null;
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
      if (!this.folders.has(path.slice(0, at))) return path.slice(0, at);
    }
    return path;
  }

  reveal(cx) {
    const path = this.activeFile();
    if (!path) return notify({ title: "Cannot reveal this file", body: "The active editor file must be inside the folder shown in Files." });
    if (this.context?.exclude.matches(path)) return notify({ title: "Hidden by Files: Exclude" });
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) this.folders.add(path.slice(0, i));
    this.handle.focus();
    this.anchor = null;
    this.cursor = this.scrollTo = path;
    this.refresh(cx, true);
    cx.notify();
  }

  treeKey(e, cx) {
    if (!this.handle.is_focused()) return;
    this.pendingPreview = null;
    const m = e.modifiers ?? {};
    const at = this.tree.indexOf(this.cursor), path = this.tree[at];
    if (e.key === "delete" && m.shift && !m.control && !m.alt && !m.platform && ops.canShiftDelete(this.on)) {
      cx.stop_propagation();
      if (!e.is_held) this.removeSelected(cx, true);
      return;
    }
    // Keep clipboard shortcuts local to the focused Windows file tree. Do
    // not rebind terminal interrupts or editor shortcuts at the app level.
    if (m.control && !m.alt && !m.shift && !m.platform && (e.key === "x" || e.key === "c" || e.key === "v") &&
        this.root && window()?.platform === "windows" && ops.canShare(this.on)) {
      cx.stop_propagation();
      if (e.is_held) return;
      if (e.key === "c" || e.key === "x") {
        const paths = this.chosen(true);
        if (paths.length) this.act({ op: e.key === "x" ? "cut" : "clip", root: this.root, on: this.on, paths }, cx);
      } else {
        const to = path ? (this.entry(path)?.dir ? path : ops.parent(path)) : "";
        this.act({ op: "paste", root: this.root, on: this.on, to }, cx);
      }
      return;
    }
    // Shift+↑/↓: the selection grows or shrinks from the anchor to the row the keyboard moves to.
    if (m.shift && !m.control && !m.alt && !m.platform && (e.key === "up" || e.key === "down")) {
      if (!this.tree.length) return;
      const next = this.tree[Math.max(0, Math.min(this.tree.length - 1, at + (e.key === "down" ? 1 : -1)))];
      const from = this.selection?.size && this.tree.includes(this.anchor) ? this.anchor : path ?? next;
      this.anchor = from;
      this.selection = range(this.tree, from, next);
      this.cursor = next;
      this.showRow(next);
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (Object.values(m).some(Boolean)) return;
    let next = path;
    if (e.key === "escape") {
      if (this.cut || this.writing?.next?.op === "cut") {
        this.cut = null;
        if (this.writing) this.writing.next = this.writing.paste = null;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      // The keyboard goes to the pane: a single click's taking it back (holdKeys()) is over.
      this.opens = (this.opens ?? 0) + 1;
      const pane = focused()?.pane;
      if (pane) {
        run("pane.focus", { pane });
        if (panes().some(p => p.pane === pane && p.mod === EDITOR)) run("file-editor.focus");
      }
    } else if (!this.tree.length) return;
    else if (e.key === "down" || e.key === "up") {
      next = this.tree[Math.max(0, Math.min(this.tree.length - 1, at + (e.key === "down" ? 1 : -1)))];
    } else if (e.key === "left") {
      if (this.folders.has(path)) this.toggle(path, cx);
      else if (path) next = ops.parent(path) || path;
    } else if (e.key === "right" || e.key === "enter") {
      if (this.entry(path ?? "")?.dir) {
        if (e.key === "enter" || !this.folders.has(path)) this.toggle(path, cx);
        else if (ops.parent(this.tree[at + 1] ?? "") === path) next = this.tree[at + 1];
      } else if (path && e.key === "enter") this.open(path);
    } else return;
    if (next) { this.cursor = next; this.showRow(next); }
    // A plain arrow leaves the keyboard's row alone selected (none drawn as selected), as a click.
    if (e.key !== "enter" && e.key !== "escape") { this.selection = new Set(); this.anchor = this.cursor; }
    cx.stop_propagation();
    cx.notify();
  }

  showRow(path) {
    // The next frame may have different spacers. Keep the path until its
    // actual child index is known, even if the row happens to be drawn now.
    if (this.virtual) this.scrollTo = path;
    else this.scroll.scroll_to_item(this.tree.indexOf(path));
  }

  scrollToRow(index) {
    const start = this.visibleRows.start;
    this.scroll.scroll_to_item(index - start + Number(start > 0));
  }

  syncWindow(cx) {
    if (!this.visibleRows) return;
    const next = rowWindow(this.tree.length, this.scroll);
    if (next.start !== this.visibleRows.start || next.end !== this.visibleRows.end) cx.notify();
  }

  scrolled(cx) {
    if (!this.virtual || this.framePending) return;
    // The scroll handle reports the previous layout during the wheel event.
    this.framePending = true;
    cx.timer.after(12, cx => { this.framePending = false; this.syncWindow(cx); });
  }

  // Keep all paths for arrow keys, selection ranges and reveal, but no UI
  // elements or handlers for rows outside the viewport and its buffer.
  indexRows(prefix, depth, out, git, ignored) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      out.push({ path, prefix, entry, depth, open, git, ignored });
      if (entry.dir && open) {
        const childGit = entry.repo ? this.nestedGit.get(path) ?? EMPTY_GIT : git;
        const childIgnored = !entry.repo && (ignored || git.ignored.has(ops.under(this.root, path)));
        this.indexRows(path, depth + 1, out, childGit, childIgnored);
      }
    }
    return out;
  }

  rows(prefix, depth, out, t, s) {
    // Scrolling and changing selection only rebuild the small visible slice.
    if (!this.rowIndex) {
      this.rowIndex = this.indexRows(prefix, depth, [], s.git, s.ignored);
      this.tree = this.rowIndex.map(row => row.path);
    }
    const rows = this.rowIndex;
    const colors = s.loopy ? LOOPY_FILES : t;
    // Preserve room for the name and Git badge even in deeply nested trees.
    const indent = this.bare ? 16 : s.indent ?? 18;
    const maxDepth = this.bare ? Math.max(1, Math.floor(((this.scroll?.viewport_size()?.width || 300) - 164) / indent)) : Infinity;
    const target = this.scrollTo ? this.tree.indexOf(this.scrollTo) : -1;
    const { start, end } = this.visibleRows = rowWindow(rows.length, this.scroll, target);
    this.virtual = start > 0 || end < rows.length;
    const d = this.drag, aim = this.over?.dir ?? null, sel = this.selection ?? NONE;
    const dragged = d?.moving && !d.out ? new Set((d.items ?? [d]).map(i => i.path)) : NONE;
    if (start) out.push(div().h(start * ROW).flex_none());
    for (let i = start; i < end; i++) {
      const { entry, path, open, depth, git } = rows[i];
      const absolute = ops.under(this.root, path);
      const nested = entry.repo && open ? this.nestedGit.get(path) : null;
      const change = git.marks[absolute];
      // A folder's own mark (a submodule) counts as a change inside it.
      let mark = (entry.dir ? git.changed[absolute] : null) ?? change?.mark;
      if (nested?.rootMark) mark = mix(mark, nested.rootMark);
      const ignored = rows[i].ignored || git.ignored.has(absolute);
      const color = mark ? markColor(colors, mark) : colors.foreground;
      const icon = fileIcon(this.fileIcons, absolute, { dir: entry.dir, open, light: s.light });
      const picture = icon ? image(icon) : svg(entry.dir ? "mods/files/folder.svg" : "mods/files/file.svg").text_color(t.muted);
      // A drop goes into the folder the pointer is on, or the one the file under it is in.
      const into = entry.dir ? path : rows[i].prefix;
      const target = aim !== null && aim !== "" && ops.within(path, aim);
      // Selected with Cmd, Ctrl or Shift: its own color, apart from the editor's file and the hover.
      const picked = sel.has(path);
      const level = Math.min(depth, maxDepth);
      const active = path === s.highlight;
      const row = h_flex().id(`file-${path}`).h(ROW).flex_none().pl(8 + level * indent).pr(8).gap(this.bare ? 6 : 7).items_center().rounded(5).cursor_pointer()
        .when(this.bare, el => el.relative().tooltip(path))
        .when(target, el => el.bg(path === aim ? t.selected : t.hover))
        .when(!target && picked, el => el.bg(t.selection))
        .when(!target && !picked && active, el => el.bg(!this.bare && s.focused ? t.selected : t.list_selection ?? t.selected))
        .when(!target && !picked && !active, el => el.hover(st => st.bg(t.hover)))
        .when(dragged.has(path) || this.cut?.marked.has(path), el => el.opacity(0.5))
        // Herdr's file drag: the name follows the pointer, and a terminal takes it as a path:
        // all those selected, from one of them. The move within the list is this panel's own,
        // on the same press.
        .drag_paths(picked && s.dragAll ? s.dragAll : [absolute], { on: this.on ?? null })
        // Drawn again at once: from that draw on, the panel watches the window (follow(), ended()).
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.press(e, path, entry, cx);
        })
        .on_mouse_move((e, cx) => { if (this.drag) { this.stir(e, cx); this.aim(into, cx); } })
        // The drop is on this row, wherever the last move was seen. A drop from Finder never
        // gets here: on_drop runs first, and stops the release.
        .on_mouse_up("left", (e, cx) => { this.aim(into, cx); this.release(cx, path, e.click_count, Boolean(e.modifiers?.alt)); })
        .on_mouse_down("right", (e, cx) => {
          cx?.stop_propagation?.(); // Do not also open the surrounding tree's menu.
          if (sel.size > 1 && sel.has(path))
            return this.menu({ path, dir: entry.dir, paths: ordered(this.tree, sel) }, e?.modifiers?.shift);
          // Any other row is selected alone, and has its own menu.
          if (this.selection?.size) this.selection = new Set();
          this.cursor = this.anchor = path;
          cx?.notify();
          const diff = !entry.dir && change ? { root: git.checkout, path: change.path, group: change.group } : null;
          // A new file still has no history after another edit changes its badge to M.
          const tracked = !entry.dir && git.root && !ignored && !change?.newFile && absolute.startsWith(`${git.root}/`);
          const history = tracked ? { root: git.checkout, path: absolute.slice(git.root.length + 1) } : null;
          this.menu({ path, dir: entry.dir, repo: entry.repo ?? git.checkout, diff, history }, e?.modifiers?.shift);
        })
        .on_drop((e, cx) => this.dropped(e.paths, into, cx))
        .child(entry.dir ? svg(`mods/file-explorer/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(picture.size(16).flex_none().when(ignored, el => el.opacity(0.45)))
        .child(div().flex_1().min_w(0).truncate()
          .when(this.bare && !entry.dir, el => el.text_ellipsis_middle())
          .text_color(ignored ? t.dim : this.bare && entry.dir && !mark ? t.muted : color).child(entry.name))
        .when(Boolean(entry.repo) && ignored, el => el.child(div().id(`repo-${path}`).size(14).flex_none()
          .tooltip("Nested Git repository · ignored by the enclosing repository")
          .child(this.fileIcons ? image("mods/better-icons/icons/git.svg").size(14)
            : svg("mods/workspace-chrome/git-branch.svg").size(14).text_color(t.accent))))
        // Center dots and file badges in the same 16px column.
        .when(Boolean(mark), el => el.child(entry.dir
          ? div().size(6).mx(5).flex_none().rounded(3).bg(color).opacity(0.4)
          : div().w(16).flex_none().text_center().text_size(this.bare ? 12 : 11.5).font_semibold().text_color(color)
            .when(!this.bare, el => el.opacity(0.75)).child(mark)));
      if (this.bare) {
        // Absolute guides leave the full row as the drag and click target.
        // At the depth cap, keep the guides nearest the file.
        let parent = rows[i].prefix;
        for (let column = level - 1; column >= 0; column--) {
          const onPath = s.highlight && ops.within(s.highlight, parent);
          row.child(div().absolute().top(0).bottom(0).left(14 + column * indent).w(1)
            .bg(onPath ? t.accent : t.border).when(onPath, el => el.opacity(0.55)));
          parent = ops.parent(parent);
        }
        if (active && !target) row.child(div().absolute().left(0).top(2).bottom(2).w(2).rounded(1).bg(t.accent));
      }
      out.push(row);
    }
    if (end < rows.length) out.push(div().h((rows.length - end) * ROW).flex_none());
    return out;
  }

  // The room under the list: a drop there goes to the top folder.
  tail() {
    return div().id("files-tail").flex_1().min_h(24)
      .on_mouse_move((e, cx) => { if (this.drag) { this.stir(e, cx); this.aim("", cx); } })
      .on_mouse_up("left", (_e, cx) => { this.aim("", cx); this.release(cx); })
      // Taken here, not left to the list around it: a drop from Finder is a release too, and this
      // element's own on_drop runs before its on_mouse_up, and stops it.
      .on_drop((e, cx) => this.dropped(e.paths, "", cx));
  }

  // The pointer moved, anywhere in the window, with an entry pressed: on_window_mouse_move on
  // the panel's root, so `e.local_position` is against the panel's box (both in window pixels).
  // Only what is drawn follows from where it is: outside the panel, or over its header, nothing
  // is aimed at; outside, nothing is faded. The drag itself goes on, and may come back.
  follow(e, cx) {
    const d = this.drag;
    if (!d) return;
    // No button held: the release was never seen (the drag went out of the window and ended
    // there, where Herdr hears nothing more of it). What is left of it must not be a drop.
    if (e.pressed_button !== "left") return this.still(cx);
    this.stir(e, cx);
    const l = e.local_position, b = e.bounds;
    const out = l.x < 0 || l.y < 0 || l.x >= b.width || l.y >= b.height;
    // The header is in the panel's pixels: at a zoom, the window has more of them.
    if (out || l.y < (this.bare ? BARE_HEAD : HEAD) * (Number(settings()?.zoom) || 1)) this.aim(null, cx);
    if (out !== Boolean(d.out)) { d.out = out; cx.notify(); }
  }

  // The left button went up, anywhere in the window: every drag of this panel ends with it.
  // Herdr's window observers run between GPUI's capture and bubble phases, so this comes before
  // the handlers of the same release in the panel: a row's or the tail's on_mouse_up, which drop
  // or click (release()), and an on_drop, which takes a drop from Finder (dropped()) and stops
  // the release there. Ending the drag here would take it from them. So it ends once the release
  // has been through them, a step later, unless one of them ended it, or a new press began
  // another.
  ended(cx) {
    const d = this.drag;
    if (d) cx.timer.after(0, cx => { if (this.drag === d) this.still(cx); });
  }

  // The pointer moved with an entry pressed: far enough from the press, the drag is `moving`,
  // and the entry is faded.
  stir(e, cx) {
    const d = this.drag;
    if (!d.moving && Math.hypot(e.position.x - d.x, e.position.y - d.y) > DRAG_FROM) { d.moving = true; cx.notify(); }
  }

  syncExcludes(cx) {
    const context = this.context;
    const exclude = currentExcludes(context.exclude, context.on);
    if (exclude === context.exclude) return false;
    // The Python worker and every cached listing belong to the previous rules.
    this.worker?.stop();
    context.exclude = exclude;
    this.pendingPreview = null;
    this.drag = this.over = null;
    for (const path of this.folders) {
      if (exclude.matches(path)) { this.folders.delete(path); this.entries.delete(path); }
    }
    for (const [path, rows] of this.entries) {
      this.entries.set(path, rows.filter(e => !exclude.matches(path ? path + "/" + e.name : e.name)));
    }
    this.refresh(cx, true);
    return true;
  }

  render(cx) {
    if (this.other) return this.other.render(cx);
    if (key() !== this.context?.key) this.refresh(cx);
    else if (!this.syncExcludes(cx)) this.refreshIfDue(cx);
    // A menu or a dialog left something to do. Taken in a task: only one copy gets it.
    // Waits one step first, in its own scope and outside the draw: act() notifies. A second render
    // meanwhile finds nothing to take.
    if (ops.waiting()) cx.spawn(async cx => { await cx.sleep(0); const r = ops.take(); if (r) this.act(r, cx); });
    const t = theme();
    const active = this.activeFile(), shown = this.shown(active);
    const reveal = shared("file-explorer.reveal");
    // Begun in the draw: the task waits `cx.sleep(0)` first, out of the draw and still this
    // panel. Not `await null`, whose continuation can run under another mod (one job queue).
    if (reveal && reveal.tab === focused()?.tab) cx.spawn(async cx => {
      await cx.sleep(0);
      if (shared("file-explorer.reveal")?.at !== reveal.at) return;
      setShared("file-explorer.reveal", null);
      if (Date.now() - reveal.at < 10000 && focused()?.tab === reveal.tab &&
          shared("file-editor.shown")?.[reveal.tab]?.path === reveal.path &&
          (this.on ?? null) === reveal.on) this.reveal(cx);
    });
    const focusedTree = this.handle.is_focused();
    const highlight = focusedTree ? this.cursor ?? shown ?? this.entries.get("")?.[0]?.name : shown;
    // What a drag from a row of several selected hands a terminal: all of their paths.
    const dragAll = this.root && this.selection.size > 1 ? outermost([...this.selection]).map(p => ops.under(this.root, p)) : null;
    // Bare in the sheet, as Herdr's own Files: no frame of its own, a 32 px header with no line.
    // A window (`props().overlay`) is never in the sheet; `props().bare` says so outright.
    const p = props(), bare = this.bare = p?.bare === true || (!p?.overlay && inSheet());
    const loopy = settings().theme === "loopy-monokai";
    const list = this.rows("", 0, [], t, {
      light: isLight(t.background), ignored: this.inIgnored, git: this.git, highlight, dragAll, loopy, indent: loopy ? 10 : 18, focused: focusedTree,
    });
    // What is no longer drawn (moved, trashed, gone in a refresh, in a folder folded) is no
    // longer selected.
    this.selection = prune(this.selection, this.tree);
    if (this.scrollTo) {
      const index = this.tree.indexOf(this.scrollTo);
      if (index >= 0) { this.scrollToRow(index); this.scrollTo = null; }
      else if (!this.loading) {
        this.scrollTo = null;
        cx.spawn(async cx => { await cx.sleep(0); notify({ title: "File is outside the visible tree", body: this.error || "The file is missing or the folder listing reached its limit." }); });
      }
    }
    if (!this.scrollTo && this.cursor !== "" && !this.tree.includes(this.cursor)) {
      this.anchor = null;
      this.cursor = this.tree.includes(shown) ? shown : this.tree[0] ?? null;
    }
    return v_flex().id("files").track_focus(this.handle).on_key_down((e, cx) => this.treeKey(e, cx)).size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(bare ? 14 : 13)
      .on_hover((over, cx) => { if (over && this.root) Menu.preload(cx, this.on); })
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      // Only while an entry is pressed: every move in the window is a call into the script.
      .when(Boolean(this.drag), el => el
        .on_window_mouse_move((e, cx) => this.follow(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.ended(cx)))
      // A release outside the window can be missed. Cancel stale drags on a new press.
      .on_mouse_down("left", (e, cx) => this.panelPress(e, cx))
      .on_mouse_down_out((_e, cx) => { this.pendingPreview = null; this.still(cx); })
      .child(h_flex().id("files-head").h(bare ? BARE_HEAD : 42).flex_none().pl(bare ? 12 : 14).pr(bare ? 6 : 14).gap(bare ? 4 : 8).items_center()
        .text_size(13)
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .on_mouse_down("right", () => this.menu())
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(bare ? t.muted : t.dim).child(this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(active), el => el.child(h_flex().id("files-reveal").size(24).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
          .hover(st => st.bg(t.hover)).tooltip("Reveal active file in Files").on_click((_e, cx) => this.reveal(cx))
          .child(svg("mods/file-explorer/reveal.svg").size(15).text_color(t.muted))))
        .child(h_flex().id("files-exclude").size(24).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
          .hover(st => st.bg(t.hover)).tooltip("Files: Exclude")
          .on_click(() => openOverlay({ mod: MOD, kind: "dialog", width: 760, height: 504, props: { exclude: true } }))
          .child(svg("mods/file-explorer/filter.svg").size(15).flex_none().text_color(t.muted)))
        // To the Search panel, which takes this one's place.
        .child(h_flex().id("files-search").size(24).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
          .hover(st => st.bg(t.hover))
          .tooltip(keyOf(`${SEARCH}.open`) ? `Search in the project (${keyOf(`${SEARCH}.open`)})` : "Search in the project")
          .on_click(() => run(`${SEARCH}.open`))
          .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.muted))))
      .child(v_flex().id("files-tree").track_scroll(this.scroll).flex_1().min_h(0).overflow_y_scrollbar().p(TREE_PAD).border_1().border_color(this.over?.dir === "" ? t.accent : CLEAR).rounded_b(10)
        .on_mouse_down("left", (_e, cx) => this.pressBackground(cx))
        .on_mouse_down("right", e => this.backgroundMenu(e?.modifiers?.shift))
        .on_size_change((_size, cx) => {
          this.syncWindow(cx);
          // During init the window and its platform may not exist yet.
          if (this.root && !checking()) Menu.preload(cx, this.on);
        })
        .on_scroll_wheel((_e, cx) => this.scrolled(cx))
        .on_mouse_move((e, cx) => { if (e.pressed_button === "left") this.scrolled(cx); })
        // A release here that no row took (the padding) ends the drag at once; ended() would a
        // step later, once it watches the window (the draw after the press).
        .on_mouse_up("left", (_e, cx) => this.still(cx))
        // From Finder, anywhere a row didn't take it: the top folder.
        .on_drop((e, cx) => this.dropped(e.paths, "", cx))
        .children(list)
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(bare ? 13 : 12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(bare ? 12 : 11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))
        .child(this.tail()));
  }
}
