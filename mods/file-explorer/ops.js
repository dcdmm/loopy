// Loopy adaptation: external-apps.js handles WSL paths for both Files and Search.
// What the panel does to files, and how its menu and dialogs ask for it.
//
// A menu or a dialog is a short-lived copy of this mod: it is gone before a program it started
// could answer. So it leaves a request in shared state, and the panel, which stays, takes it,
// runs it and reports what went wrong. A request is one of:
//   { op: "move",    root, on, from, to }   paths under root; a rename is a move in place
//   { op: "copy",    root, on, from, dir }  a duplicate next to the original, named as Finder names it
//   { op: "make",    root, on, to, dir }    a new, empty file at `to`, or (dir) a new folder
//   { op: "trash",   root, on, from }
//   { op: "delete",  root, on, paths, dirs, stamps }    permanently delete the entries checked
//                                                       by the permanent delete dialog
//   { op: "restore", root, on, trashed, to }   trashed is a bin path or a WSL trash receipt
//   { op: "add",     root, on, to, sources }   copies of files from elsewhere on this Mac (absolute
//                                              paths) into the folder `to`: a drop from Finder
//   { op: "paste",   root, on, to }         the same, for the files on the clipboard
//   { op: "pick",    root, on, to }         the same, for files the person picks: the panel opens
//                                           the system's file picker when it takes this
//   { op: "clip",    root, on, from }       onto the clipboard, as a file Finder can paste; or
//                                           `paths` (several) for all of them at once
//   { op: "open",    app, path, on, dir, repo?, localCopy? }  an external-apps.js choice for an absolute path
// The panel also takes, for several rows selected, a move with `moves: [{ from, to }]`, a trash
// with `paths`, and `{ op: "batch", steps }` (what undo takes back after one): it runs them one
// item at a time (selection.js `steps()`), so perform() only ever sees one.
// `undo: true` on a request marks the reverse of an earlier one (main.js): it only changes the toast.
// Copy Path and Copy Relative Path are no request: the clipboard takes text at once (copyPath).

import { appHome, exec, focused, notify, panes, readTextFile, run, settings, shared, setShared, window } from "herdr";
import * as external from "./external-apps.js";
import { sh } from "./sh.js";
import * as wslFiles from "./wsl-files.js";
import { copyInto, copyManyInto } from "./wsl-copy.js";
import { windowsDelete } from "./windows-delete.js";

const KEY = "file-explorer.request";
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;

export const join = (dir, name) => (dir ? `${dir}/${name}` : name);
// A path under an absolute folder: a root of `/` would give `//x` (Herdr's Files, 0.1.19).
export const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
export const parent = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
export const base = (path) => path.slice(path.lastIndexOf("/") + 1);
export const within = (path, dir) => path === dir || path.startsWith(`${dir}/`);

// Copy Path and Copy Relative Path, from the menu and from their keys: an entry's path as text on
// the clipboard, as Search copies a file's. Absolute, as it is on the entry's machine; or
// `relative`, under the folder shown (`root`), with `/` between its parts. `path` "" is the
// folder shown itself. Text needs no program, so the copy that asked writes it at once, with its
// own `cx`, and on every system: a menu does it before it is gone.
export function copyPath(cx, root, path, relative = false) {
  const text = relative ? (path || ".") : path ? under(root, path) : root;
  cx.write_to_clipboard(text);
  // The folder shown is named as the header names it: on Windows its parts are split by `\`.
  const name = path ? base(path) : root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || root;
  notify({ title: `Copied the ${relative ? "relative path" : "path"} of “${name}”`, body: text });
  return text;
}

// The same for several entries (a selection): one path a line, in the order given.
export function copyPaths(cx, root, paths, relative = false) {
  if (paths.length === 1) return copyPath(cx, root, paths[0], relative);
  const text = paths.map(p => (relative ? p : under(root, p))).join("\n");
  cx.write_to_clipboard(text);
  notify({ title: `Copied the ${relative ? "relative paths" : "paths"} of ${paths.length} items`, body: text });
  return text;
}

// The editor and diff viewer each keep one pane per tab and read a request from shared state.
export function openPane(mod, tab, request) {
  if (!tab) return;
  const selected = focused()?.pane, here = panes().filter(p => p.tab === tab);
  const existing = here.find(p => p.mod === mod), beside = here.find(p => p.pane === selected) ?? here[0];
  if (!beside) return;
  // A new comparison has the width of the workspace. When reusing it,
  // respect a manual unzoom, and leave editor splits alone.
  const maximize = mod === "git-diff" && !existing;
  setShared(`${mod}.open`, { ...request, ...(maximize ? { maximize } : {}), tab, at: Date.now() });
  if (existing) run("pane.focus", { pane: existing.pane });
  else run("pane.split", { pane: beside.pane, direction: "right", mod, props: { tab } });
}

export function request(r) {
  setShared(KEY, { ...r, at: Date.now() });
}

export const waiting = () => Boolean(shared(KEY));

// The waiting request, taken: nobody else gets it.
export function take() {
  const r = shared(KEY);
  if (!r) return null;
  setShared(KEY, null);
  return Date.now() - (r.at ?? 0) < FRESH ? r : null;
}

// Why a name can't be used: null when it can, "" when there is nothing to say yet.
export function nameError(name) {
  if (!name) return "";
  if (name === "." || name === "..") return "That name is reserved";
  if (name.includes("/")) return "A name can't contain a slash";
  if (/[\x00-\x1f\x7f]/.test(name)) return "A name can't contain control characters";
  return null;
}

// Never onto something else: 17. Only a change of case ($3) may find its target there, and
// only as the same file (`-ef`), which is what it finds where names ignore case.
const MOVE = 'if { [ -e "$2" ] || [ -L "$2" ]; } && ! { [ "$3" = case ] && [ "$1" -ef "$2" ]; }; then exit 17; fi; [ -e "$1" ] || [ -L "$1" ] || exit 18; mv -- "$1" "$2"';

// A new, empty file at $1, or a folder ($3 = dir), in the folder $2 (gone: 20). Never onto
// something else (17): the check is for the message, and `mkdir` and the no-clobber create are
// what hold if a name is taken in between.
const MAKE = 'if [ -e "$1" ] || [ -L "$1" ]; then exit 17; fi; [ -d "$2" ] || exit 20; if [ "$3" = dir ]; then mkdir -- "$1"; else ( set -C; : > "$1" ); fi';

// A copy of $1 in the folder $2, never onto something else. The name is $3 + " copy" + $4, then
// " copy 2", " copy 3"… from $5 on, and the free one is claimed here ($5 = 0: the name itself or
// nothing, 17). Claiming is `mkdir` or a no-clobber create, so two copies at once can't pick the
// same name. Prints the name used. A copy that fails is removed: it was made here. A folder is
// never copied into itself (22), wherever links make that happen.
const COPY = 'src=$1; dir=$2; stem=$3; ext=$4; n=$5; '
  + '[ -e "$src" ] || [ -L "$src" ] || exit 18; [ -d "$dir" ] || exit 20; '
  + 'folder() { [ -d "$src" ] && [ ! -L "$src" ]; }; '
  + 'if folder; then a=$(cd "$src" && pwd -P) && b=$(cd "$dir" && pwd -P) || exit 21; case "$b/" in "$a"/*) exit 22;; esac; fi; '
  + 'while :; do case $n in 0) name=$stem$ext;; 1) name="$stem copy$ext";; *) name="$stem copy $n$ext";; esac; t=$dir/$name; '
  + 'if folder; then mkdir "$t" 2>/dev/null && break; else ( set -C; : > "$t" ) 2>/dev/null && break; fi; '
  + '[ -e "$t" ] || [ -L "$t" ] || exit 19; [ "$n" = 0 ] && exit 17; n=$((n+1)); [ "$n" -gt 999 ] && exit 19; done; '
  + 'if folder; then cp -pPR "$src/." "$t"; else cp -pPR "$src" "$t"; fi || { rm -rf "$t"; exit 21; }; printf %s "$name"';
// A big folder takes a while to copy; this is the most `exec` allows.
const COPY_TIMEOUT = 600000;

// A path under the folder shown that names an entry: not empty, and no `.` or `..` part.
const plainPath = (p) => typeof p === "string" && !p.includes("\0") && p.split("/").every((s) => s && s !== "." && s !== "..");

// One line per entry, even for names containing newlines. Both GNU and BSD stat
// inspect the link itself. Include size and high-resolution mtime and ctime
// because the filesystem can immediately reuse a deleted file's inode.
const DELETE_STAT = `LC_ALL=C TZ=UTC0; export LC_ALL TZ
if stat -c %i / >/dev/null 2>&1; then
  stamp() { stat -c '%F:%d:%i:%s:%y:%z' "$@"; }
else
  stamp() { stat -f '%HT:%d:%i:%z:%.9Fm:%.9Fc' "$@"; }
fi
`;
const STALE_DELETE = "The selection changed or could not be verified. Review it and try again.";
const WINDOWS_DELETE_ERROR = "The selection changed, is in use, or could not be verified. Use File Explorer for links or non-local drives.";

function deleteTargets({ root, on, paths }) {
  if (!on && !window()?.platform) return false;
  if (typeof root !== "string" || root.includes("\0") || !Array.isArray(paths) ||
      !paths.length || !paths.every(plainPath)) return false;
  return (!on && windows()) || (root.startsWith("/") && (!canTrash(on) || wsl(on)));
}

function verifiedTypes({ paths, dirs, stamps }) {
  return Array.isArray(stamps) && stamps.length === paths.length && Array.isArray(dirs) &&
    dirs.length === paths.length && paths.every((_, i) => {
      const stamp = stamps[i];
      if (typeof stamp !== "string" || !/^[a-z ]+:\d+:\d+:\d+:.+:.+$/i.test(stamp)) return false;
      // The tree shows a link to a directory as a folder, but only the link may be removed.
      return /^symbolic link:/i.test(stamp) || /^directory:/i.test(stamp) === dirs[i];
    });
}

// Local cuts keep their source identities in the panel only. Verify the
// entire batch (including hidden destinations) before moving the first item.
export async function cutStamps(root, paths, targets = []) {
  if (window()?.platform !== "windows" || !absolute(root) || !paths.length ||
      !paths.every(plainPath) || !targets.every(plainPath)) throw Error("Invalid cut selection.");
  const script = DELETE_STAT + `
while [ "$1" != "" ]; do
  if [ -e "$1" ] || [ -L "$1" ]; then exit 17; fi
  shift
done
shift
stamp "$@"`;
  const args = [...targets.map(p => under(root, p)), "", ...paths.map(p => under(root, p))];
  const done = await sh(["-c", script, "file-explorer", ...args]);
  if (done.code === 17) throw Error("A file with the same name already exists in the destination.");
  const stamps = done.stdout.trimEnd().split(/\r?\n/);
  if (done.code !== 0 || stamps.length !== paths.length || stamps.some(s => !s))
    throw Error("A selected file could not be verified. Cut the selection again.");
  return stamps;
}

// On the local GNU shells (WSL and Git for Windows), refuse collisions
// even if another program creates the destination after the preflight.
const CUT_MOVE = DELETE_STAT + `
current=$(stamp "$1") && [ "$current" = "$3" ] || exit 19
mv -nT -- "$1" "$2" || exit 1
if [ -e "$1" ] || [ -L "$1" ]; then exit 17; fi
stamp "$2" || :`;

// Run once before enabling confirmation. Keep this off the directory listing path.
export async function prepareDelete(r) {
  if (!deleteTargets(r)) throw new Error("Nothing to delete");
  const done = !r.on && windows()
    ? await powershell(windowsDelete(r, false, psQuote))
    : await sh(["-c", DELETE_STAT + 'stamp "$@"', "file-explorer", ...r.paths.map(p => under(r.root, p))], { on: r.on });
  const checked = { ...r, stamps: done.stdout.trimEnd().split(/\r?\n/) };
  if (done.code !== 0 || !verifiedTypes(checked)) throw new Error(!r.on && windows() ? WINDOWS_DELETE_ERROR : STALE_DELETE);
  return checked;
}

// Check the whole selection before deleting any of it, then recheck each
// entry just before removal. Only a confirmed real directory gets recursion.
const ERASE = DELETE_STAT + `
verify() {
  case "$1" in ""|/) exit 2;; esac
  current=$(stamp "$1") && [ -n "$2" ] && [ "$current" = "$2" ] || exit 17
}
preflight() {
  while [ "$#" -gt 0 ]; do verify "$1" "$2"; shift 2; done
}
if [ "$#" -gt 2 ]; then preflight "$@"; fi
while [ "$#" -gt 0 ]; do
  verify "$1" "$2"
  case "$2" in
    directory:*|Directory:*) rm -rf -- "$1" ;;
    *) rm -f -- "$1" ;;
  esac || exit 1
  shift 2
done`;

// How a duplicate of `name` is named: { stem, ext, n }, for COPY. "a.txt" gives "a copy.txt",
// and "a copy.txt" gives "a copy 2.txt". A folder, like a dotfile, is all name.
export function copyName(name, dir) {
  const dot = dir ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
  const again = /^(.+) copy(?: (\d+))?$/.exec(stem);
  return again ? { stem: again[1], ext, n: Number(again[2] ?? 1) + 1 } : { stem, ext, n: 1 };
}

// Where `trash -v` says it put the file: the line is `# Moved "<from>" to "<where>"`.
function trashedPath(out) {
  const line = out.split("\n").find((l) => l.startsWith('# Moved "') && l.endsWith('"')) ?? "";
  const at = line.lastIndexOf('" to "');
  const path = at < 0 ? "" : line.slice(at + 6, -1);
  return path.startsWith("/") ? path : null;
}

// Windows, outside Herdr's WSL mode (where `exec` runs in Linux and paths are Linux paths).
const windows = () => window()?.platform === "windows" && !settings()?.wsl;
export const wsl = on => !on && window()?.platform === "windows" && Boolean(settings()?.wsl);
const macos = () => window()?.platform === "macos";

// Only the local machine may use its trash or system file clipboard.
export const canTrash = (on) => !on && (macos() || window()?.platform === "windows");
export const canShiftDelete = on => !on && window()?.platform === "windows";
export const canShare = canTrash;

// What the system calls them, for the menu and the toasts.
export const trashName = (path) => (windows() || (wsl() && mounted(path)) ? "Recycle Bin" : "Trash");
export const filesApp = () => (window()?.platform === "windows" ? "File Explorer" : "Finder");

// An absolute path of this computer: `/x`, or on Windows `C:\x`, `C:/x` or `\\server\share`.
const absolute = (p) => typeof p === "string" && (windows() ? /^(?:[a-z]:[\\/]|\\\\[^\\]+\\)/i.test(p) : p.startsWith("/"));

// A Windows path as this panel writes paths: with `/` between its parts.
export const slashes = (p) => (windows() ? p.replace(/\\/g, "/") : p);

// A remote file may also exist on this Mac. Check the exact path locally, without reading
// the file or asking the remote machine. A folder at the same path doesn't count.
export async function hasLocalCopy(path) {
  if (!macos() || !absolute(path) || path.split("/").includes("..")) return false;
  return exec("/bin/test", ["-f", path], { timeout: 2000 }).then(r => r.code === 0, () => false);
}

// PowerShell: a literal string, and a script run with errors stopping it and UTF-8 out.
const psQuote = (s) => `'${s.replace(/['‘’‚‛]/g, "$&$&")}'`;
const powershell = (script, timeout = 60000) => exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`], { timeout });

// Verify the mount using the parent only. wslpath -w on the item itself
// can dereference a link and send its target to the Windows Recycle Bin.
const mounted = path => /^\/mnt\/[a-z](?:\/|$)/i.test(path);
async function drivePath(path) {
  const [, , drive, ...parts] = path.split("/");
  if (!parts.length || parts.some(p => /[\x00-\x1f\\:*?"<>|\uf000-\uf01f]|[. ]$/.test(p) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(p)) ||
    parts[0].toLowerCase() === "$recycle.bin") throw Error("Invalid Windows file path.");
  const result = await exec("wslpath", ["-w", parent(path)], { timeout: 5000 });
  const expected = drive.toUpperCase() + ":\\" + parts.slice(0, -1).join("\\");
  if (result.code !== 0 || result.stdout.replace(/\r?\n$/, "") !== expected)
    throw Error("The Windows drive or folder could not be verified.");
  return drive.toUpperCase() + ":\\" + parts.join("\\");
}

// Linux home trash. Keep the helper lazy and its receipt opaque to the panel.
let trashProgram;
async function linuxTrash(op, argument, receipt) {
  if (op === "restore" && (typeof receipt !== "string" || !/^[a-f0-9.]+$/.test(receipt)))
    return { error: "Invalid WSL trash receipt." };
  trashProgram ??= await readTextFile(appHome() + "/mods/file-explorer/trash.py");
  if (!trashProgram) return { error: "The WSL trash helper is missing." };
  const args = ["-I", "-B", "-S", "-c", trashProgram, op, argument];
  if (op === "restore") args.push(receipt);
  const done = await exec("python3", args, { timeout: op === "trash" || op === "restore" ? 30000 : 120000 });
  if (done.code !== 0) return { error: done.stderr.trim() || "WSL trash requires Python 3." };
  const result = JSON.parse(done.stdout);
  if (result?.error) return { error: result.error };
  if (!result || typeof result !== "object" || (op === "trash" && !result.trashed))
    return { error: "The WSL trash operation could not be verified." };
  return result;
}

// The management page only targets the active distribution's home trash.
// A Windows bin, even for files on /mnt/c, is always managed by Windows.
export async function manageTrash(action, data, distro) {
  if (!wsl() || distro !== settings().wsl) throw Error("Open the WSL distribution again.");
  let result;
  if (action === "restore") {
    if (!absolute(data.path) || mounted(data.path)) throw Error("Invalid WSL trash entry.");
    result = await linuxTrash("restore", data.path, data.ticket);
  } else if (["list", "empty", "cleanup"].includes(action)) {
    result = await linuxTrash(action, JSON.stringify(data));
  } else throw Error("Invalid WSL trash command.");
  if (result.error) throw Error(result.error);
  return result;
}

const binRecord = `function OriginalPath($record) {
  $b = [IO.File]::ReadAllBytes($record)
  if ($b.Length -lt 28) { return }
  $v = [BitConverter]::ToInt64($b, 0)
  if ($v -eq 2) {
    $n = [BitConverter]::ToInt32($b, 24)
    if ($n -gt 0 -and $n -le ($b.Length - 28) / 2) { return [Text.Encoding]::Unicode.GetString($b, 28, $n * 2 - 2) }
  } elseif ($v -eq 1) {
    return [Text.Encoding]::Unicode.GetString($b, 24, [Math]::Min(520, $b.Length - 24)).TrimEnd([char]0)
  }
}
$bin = Join-Path ([IO.Path]::GetPathRoot($p)) ('$Recycle.Bin\\' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)`;

// To the Recycle Bin, as File Explorer's Delete does, then prints where it went: the `$R…`
// file of the item in the bin of its drive, found by the original path its `$I…` record holds
// (format 2: the path's length at 24, the path from 28; format 1: the path from 24). Undo moves
// that file back and removes the record (recordOf). Exits 18 when the file is gone.
//
// Where an item can't be recycled, Windows deletes it for good, and without asking when told
// not to confirm, as a script must. So a drive with no Recycle Bin (a network share or a mapped
// network drive, a USB stick) is refused before anything happens (23). On one with a bin, an
// item too big for it gets Windows' own question, as in File Explorer (FOF_WANTNUKEWARNING,
// which only SHFileOperation takes): a no is 24, and a yes deletes it with nothing to print.
const RECYCLE = (path, guard) => `$p = [IO.Path]::GetFullPath(${psQuote(path)})
if (-not (Test-Path -LiteralPath $p)) { exit 18 }
${guard ? 'if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { exit 25 }' : ''}
$root = [IO.Path]::GetPathRoot($p)
if ($root.StartsWith('\\\\') -or (New-Object IO.DriveInfo $root).DriveType -ne 'Fixed') { exit 23 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HerdrRecycleBin {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Op { public IntPtr hwnd; public uint func; public string from; public string to; public ushort flags; public int aborted; public IntPtr mappings; public string title; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHFileOperation(ref Op op);
  public static int Recycle(string path) {
    Op op = new Op();
    op.func = 3; // FO_DELETE
    op.from = path + "\\0"; // a list, ended by an empty name
    op.flags = 0x4 | 0x10 | 0x40 | 0x400 | 0x4000; // SILENT, NOCONFIRMATION, ALLOWUNDO, NOERRORUI, WANTNUKEWARNING
    int r = SHFileOperation(ref op);
    return r == 0 && op.aborted != 0 ? 1223 : r;
  }
}
'@
$since = [DateTime]::UtcNow
$r = [HerdrRecycleBin]::Recycle($p)
if ($r -eq 1223) { exit 24 }
if ($r -ne 0) { [Console]::Error.Write("Windows refused it (error $r)"); exit 1 }
${binRecord}
foreach ($i in @(Get-ChildItem -LiteralPath $bin -Force -Filter '$I*' -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTimeUtc -ge $since } | Sort-Object LastWriteTimeUtc -Descending)) {
  try { $o = OriginalPath $i.FullName } catch { continue }
  if ($o -ieq $p) { [Console]::Out.Write((Join-Path $bin ('$R' + $i.Name.Substring(2)))); exit 0 }
}`;

// WSL cannot move a Windows bin path with its Linux shell. Only put back
// the current user's own matching record, without replacing a newer file.
async function restoreDrive(path, item) {
  if (typeof item !== "string" || !/^[a-z]:\\\$Recycle\.Bin\\S-1-[0-9-]+\\\$R[^\\/:*?"<>|\x00-\x1f]+$/i.test(item))
    return { error: "Invalid Recycle Bin item." };
  const done = await powershell(`$p = ${psQuote(path)}
${binRecord}
$item = ${psQuote(item)}
if ([IO.Path]::GetDirectoryName($item) -ine $bin) { exit 18 }
$record = Join-Path $bin ('$I' + [IO.Path]::GetFileName($item).Substring(2))
if (-not [IO.File]::Exists($record) -or (OriginalPath $record) -ine $p) { exit 18 }
if (Test-Path -LiteralPath $p) { exit 17 }
if ([IO.Directory]::Exists($item)) { [IO.Directory]::Move($item, $p) }
else { [IO.File]::Move($item, $p) }
try { [IO.File]::Delete($record) } catch {}`);
  if (done.code === 17) return { error: "An item already exists at the destination. Nothing was overwritten." };
  if (done.code === 18) return { error: "The original Recycle Bin item could not be verified." };
  return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be put back" };
}

// The record beside a `$R…` file put back from the Recycle Bin: without it the bin would still
// list the item.
const recordOf = (trashed) => trashed.replace(/([\\/])\$R([^\\/]*)$/, "$1$$I$2");
const inRecycleBin = (path) => /[\\/]\$Recycle\.Bin[\\/]/i.test(path);

// A standard file drop list. Cut also returns the Windows clipboard revision.
const WIN_CLIP_WRITE = (paths, cut) => `Add-Type -AssemblyName System.Windows.Forms
$files = New-Object System.Collections.Specialized.StringCollection
${paths.map((p) => `[void]$files.Add([IO.Path]::GetFullPath(${psQuote(p)}))`).join("\n")}
${cut ? wslFiles.CUT_WRITE : "[System.Windows.Forms.Clipboard]::SetFileDropList($files)\n[Console]::Out.Write('true')"}`;

// Files on the clipboard, as Finder puts them there and takes them: `write <path>…` replaces
// what it holds, anything else prints the paths it holds as JSON. Text is not enough for this,
// and AppKit is reached through `osascript`, which asks no other app for anything.
const CLIP = 'ObjC.import("AppKit"); function run(argv) { const pb = $.NSPasteboard.generalPasteboard; '
  + 'if (argv[0] === "write") { pb.clearContents; const urls = $.NSMutableArray.alloc.init; '
  + 'for (const p of argv.slice(1)) urls.addObject($.NSURL.fileURLWithPath(p)); return String(pb.writeObjects(urls)); } '
  + 'const urls = pb.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), $()), out = []; '
  + 'for (let i = 0; i < (urls.isNil() ? 0 : urls.count); i++) { const u = urls.objectAtIndex(i); if (u.isFileURL) out.push(ObjC.unwrap(u.path)); } '
  + 'return JSON.stringify(out); }';
const macClip = (...args) => exec("osascript", ["-l", "JavaScript", "-e", CLIP, ...args]);

// Drops and picker selections come from the desktop. Clipboard paths are
// already normalized by clipboardFiles() and must not be translated twice.
export async function importSources(paths, on) {
  if (!canShare(on) || !Array.isArray(paths) || !paths.length) return { error: "Choose local files to copy." };
  if (wsl()) return wslFiles.guestPaths(paths, settings().wsl, true);
  if (!paths.every(absolute)) return { error: "Invalid file selection." };
  return { paths };
}

// File drops, picker imports and clipboard file lists have already passed
// importSources or clipboardFiles. Cuts and single items have their own paths.
export async function addBatch({ root, on, to }, sources, current) {
  const native = windows();
  if (on || (!native && !wsl()) || !absolute(root) || root.includes("\0") ||
      (to !== "" && !plainPath(to)) || (native && /[\\:]/.test(to)))
    return sources.map(() => ({ error: "Invalid paste destination." }));
  const into = to ? under(root, to) : root;
  if (!native) return copyManyInto(sources, into, current);
  if (!sources.every(path => absolute(path) && !path.includes("\0") && plainPath(base(slashes(path)))))
    return sources.map(() => ({ error: "Invalid file selection." }));
  return copyManyInto(sources.map(slashes), slashes(into), current, COPY);
}

// Only a paste from the local Files panel may authorize saving an image.
export async function clipboardFiles({ root, on, to }, current, cx) {
  if (!canShare(on)) return { error: "Only folders on this computer can take files from it" };
  try {
    if (wsl() || windows()) {
      if (!absolute(root) || (to !== "" && !plainPath(to))) return { error: "Invalid paste destination." };
      const distro = settings()?.wsl;
      const data = await wslFiles.readClipboard(distro, to ? under(root, to) : root, current, cx);
      if (data.error || distro) return data;
      if (data.cutToken && !data.paths.every(absolute)) return { error: "Invalid clipboard selection." };
      return { ...data, paths: data.paths.filter(absolute) };
    }
    const done = await macClip("read");
    if (done.code !== 0) return { error: done.stderr.trim() || "The clipboard could not be read" };
    const paths = JSON.parse(done.stdout || "[]");
    return { paths: Array.isArray(paths) ? paths.filter(absolute) : [] };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

// Runs a request. Resolves with { error }, or with what it made: { name } for a copy,
// { trashed } (where it is in the Trash, when `trash` said) for a trash, else {}.
// "add" is run one source at a time, as { op: "add", root, on, to, source }; "paste" and "pick"
// are the panel's to turn into that (main.js).
export async function perform(r) {
  try {
    if (r.op === "open") {
      if (r.localCopy && !await hasLocalCopy(r.path)) {
        return { title: "Local copy unavailable", error: r.path };
      }
      return await external.open(r.app, r);
    }
    const abs = (path) => under(r.root, path);
    const taken = (path) => ({ error: `“${base(path)}” already exists in ${parent(path) || "the top folder"}` });
    if (r.op === "move") {
      const recase = r.from !== r.to && r.from.toLowerCase() === r.to.toLowerCase() && parent(r.from) === parent(r.to);
      const done = await sh(["-c", r.cutStamp ? CUT_MOVE : MOVE, "file-explorer", abs(r.from), abs(r.to),
        r.cutStamp || (recase ? "case" : "move")], { on: r.on });
      if (done.code === 0 && r.cutStamp) return { movedStamp: done.stdout.trimEnd() };
      if (done.code === 19) return { error: "The selected file changed. It was not moved." };
      if (done.code === 17) return taken(r.to);
      if (done.code === 18) return { error: `“${base(r.from)}” is no longer there` };
      return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be moved" };
    }
    if (r.op === "copy" || r.op === "add") {
      // A duplicate goes next to the original under a new name; an added file keeps its name.
      // A file from File Explorer has `\` between its parts: `base` looks for `/`.
      const add = r.op === "add", from = add ? slashes(r.source) : abs(r.from), name = base(from);
      if (add && !canShare(r.on)) return { error: "Only folders on this computer can take files from it" };
      const { stem, ext, n } = add ? { stem: name, ext: "", n: 0 } : copyName(name, r.dir);
      const into = add ? (r.to ? abs(r.to) : r.root) : parent(from);
      if (add && wsl()) {
        if (r.to !== "" && !plainPath(r.to)) return { error: "Invalid paste destination." };
        return await copyInto(r.source, into);
      }
      const done = await sh(["-c", COPY, "file-explorer", from, into, stem, ext, String(n)], { on: r.on, timeout: COPY_TIMEOUT });
      if (done.code === 17) return taken(join(r.to, name));
      if (done.code === 18) return { error: `“${name}” is no longer there` };
      if (done.code === 19) return { error: "No free name could be made for the copy" };
      if (done.code === 20) return { error: "The folder it was going to is no longer there" };
      if (done.code === 22) return { error: "A folder can't be copied into itself" };
      return done.code === 0 ? { name: done.stdout } : { error: done.stderr.trim() || "It could not be copied" };
    }
    if (r.op === "make") {
      const done = await sh(["-c", MAKE, "file-explorer", abs(r.to), parent(abs(r.to)), r.dir ? "dir" : "file"], { on: r.on });
      if (done.code === 17) return taken(r.to);
      if (done.code === 20) return { error: "The folder it was going to is no longer there" };
      return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be created" };
    }
    if (r.op === "clip") {
      if (!canShare(r.on)) return { error: "Only files on this computer can go on its clipboard" };
      // Several at once: Finder's and File Explorer's clipboards both hold a list of files.
      const paths = Array.isArray(r.paths) ? r.paths : [r.from];
      if (!paths.length || !paths.every(plainPath)) return { error: "Invalid clipboard selection." };
      if (r.cut && !windows() && !wsl()) return { error: "Cut is only available on Windows and WSL." };
      if (wsl()) return await wslFiles.writeClipboard(paths.map(abs), settings().wsl, r.cut);
      const done = windows() ? await powershell(WIN_CLIP_WRITE(paths.map(abs), r.cut)) : await macClip("write", ...paths.map(abs));
      if (r.cut) return wslFiles.cutResult(done);
      return done.code === 0 && done.stdout.trim() === "true" ? {} : { error: done.stderr.trim() || "The clipboard didn't take it" };
    }
    if (r.op === "trash") {
      if (!canTrash(r.on)) return { error: `Only files on this computer can go to the ${trashName()}` };
      if (!plainPath(r.from)) return { error: "Invalid trash path." };
      const path = abs(r.from);
      if (wsl()) {
        if (!absolute(path) || !plainPath(path.slice(1))) return { error: "Invalid trash path." };
        if (!mounted(path)) return await linuxTrash("trash", path);
      }
      if (windows() || wsl()) {
        const done = await powershell(RECYCLE(wsl() ? await drivePath(path) : path, wsl()));
        if (done.code === 25) return { error: "Use File Explorer to recycle a Windows link." };
        if (done.code === 18) return { error: `“${base(r.from)}” is no longer there` };
        if (done.code === 23) return { error: `Its drive has no Recycle Bin, so Windows would delete “${base(r.from)}” for good: it was left as it is` };
        if (done.code === 24) return { title: `Kept “${base(r.from)}”`, error: "Nothing was deleted" };
        if (done.code !== 0) return { error: done.stderr.trim() || "It could not be moved to the Recycle Bin" };
        return { trashed: done.stdout.trim() || null };
      }
      // The system's own, by its path: another `trash` on the PATH may not take `-v`, or not as this.
      const done = await exec("/usr/bin/trash", ["-v", abs(r.from)]);
      return done.code === 0 ? { trashed: trashedPath(`${done.stdout}\n${done.stderr}`) } : { error: done.stderr.trim() || "It could not be moved to the Trash" };
    }
    if (r.op === "delete") {
      if (!deleteTargets(r)) return { error: "Nothing to delete" };
      if (!verifiedTypes(r)) return { error: STALE_DELETE };
      if (!r.on && windows()) {
        const done = await powershell(windowsDelete(r, true, psQuote), COPY_TIMEOUT);
        return done.code === 0 ? {} : { error: WINDOWS_DELETE_ERROR };
      }
      const targets = r.paths.flatMap((path, i) => [abs(path), r.stamps[i]]);
      const done = await sh(["-c", ERASE, "file-explorer", ...targets], { on: r.on, timeout: COPY_TIMEOUT });
      if (done.code === 17) return { error: STALE_DELETE };
      return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be deleted" };
    }
    if (r.op === "restore") {
      if (!canTrash(r.on)) return { error: "Cannot restore from a local trash here." };
      if (wsl()) {
        const path = abs(r.to);
        if (!absolute(path) || !plainPath(path.slice(1)) || !plainPath(r.to)) return { error: "Invalid restore path." };
        return mounted(path) ? await restoreDrive(await drivePath(path), r.trashed) : await linuxTrash("restore", path, r.trashed);
      }
      const done = await sh(["-c", MOVE, "file-explorer", r.trashed, abs(r.to), "move"], { on: r.on });
      if (done.code === 17) return taken(r.to);
      if (done.code === 18) return { error: `“${base(r.to)}” is no longer in the ${trashName()}` };
      // Out of the Recycle Bin: its record goes too, or the bin would still list the item.
      if (done.code === 0 && !r.on && inRecycleBin(r.trashed)) await sh(["-c", 'rm -f -- "$1"', "file-explorer", recordOf(r.trashed)]).catch(() => null);
      return done.code === 0 ? {} : { error: done.stderr.trim() || "It could not be put back" };
    }
    return { error: `Unknown request “${r.op}”` };
  } catch (e) {
    const error = String(e?.message ?? e);
    return r.op === "open" ? { title: "Couldn't open it", error } : { error };
  }
}
