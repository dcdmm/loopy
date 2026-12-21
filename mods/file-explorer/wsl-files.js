// Windows file-drop lists for the local WSL machine. Keep Linux paths inside
// Files and translate the entire selection before starting any copy.
import { exec } from "herdr";

const INVALID = "Choose files on a local Windows drive or in the current WSL distribution.";
// WSL decodes U+F000..U+F01F on its UNC shares, including embedded NUL and LF.
const unsafe = /[\x00-\x1f\x7f\ud800-\udfff\uf000-\uf01f\ufffd]/u;
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;

function windowsPath(path, distro) {
  if (typeof path !== "string" || unsafe.test(path)) throw Error(INVALID);
  // Only strip the long-path prefix for an ordinary drive or UNC path.
  const p = path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, "").replace(/\/$/, "");
  const unc = /^\/\/(?:wsl\$|wsl\.localhost)\/([^/]+)\/(.+)$/i.exec(p);
  const relative = unc && unc[1].toLowerCase() === distro.toLowerCase()
    ? unc[2] : /^[a-z]:\//i.test(p) ? p.slice(3) : null;
  if (!relative || relative.split("/").some(name =>
    !name || /[<>:"|?*]|[. ]$/.test(name) || device.test(name))) throw Error(INVALID);
  return p.replace(/\//g, "\\");
}

function linuxPath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || unsafe.test(path) ||
      path.slice(1).split("/").some(part => !part || part === "." || part === "..")) throw Error(INVALID);
  return path;
}

// Respect custom drive mounts. wslpath -w can resolve a symlink to an unrelated
// target, so require the exact source path to survive the reverse translation.
const TRANSLATE = `
mode=$1; shift
for item do
  if [ "$mode" = -w ]; then
    source=$item
    result=$(wslpath -w "$source") || exit 2
    back=$(wslpath -u "$result") && [ "$source" = "$back" ] || exit 3
  else
    case "$item" in
      /*) result=$item ;;
      *) result=$(wslpath -u "$item") || exit 2 ;;
    esac
    source=$result
  fi
  [ -f "$source" ] || [ -d "$source" ] || exit 18
  printf '%s\\000' "$result"
done`;

async function translate(paths, distro, toWindows, allowGuest = false) {
  if (!Array.isArray(paths) || typeof distro !== "string" || !distro) throw Error(INVALID);
  if (!paths.length) return [];
  const windows = path => windowsPath(path, distro);
  // The host may already have translated picker/drop paths. The Windows
  // clipboard, however, can only supply Windows paths.
  const inputs = paths.map(p => toWindows || (allowGuest && typeof p === "string" && /^\/[^/]/.test(p))
    ? linuxPath(p) : windows(p));
  const result = await exec("sh", ["-c", TRANSLATE, "loopy-paths", toWindows ? "-w" : "-u", ...inputs], { timeout: 30000 });
  if (result.code === 18) throw Error("A selected file is missing or unavailable in WSL.");
  if (result.code === 3) throw Error("Windows cannot address this path without changing its destination.");
  const fields = result.stdout.split("\0");
  if (result.code !== 0 || fields.pop() !== "" || fields.length !== paths.length) throw Error(INVALID);
  return fields.map(toWindows ? windows : linuxPath);
}

// Both Explorer drops and clipboard pastes must pass the same path checks.
export async function guestPaths(paths, distro, allowGuest = false) {
  try { return { paths: await translate(paths, distro, false, allowGuest) }; }
  catch (e) { return { error: String(e.message ?? e) }; }
}

const CLIPBOARD = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
`;
const READ = CLIPBOARD + `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @([System.Windows.Forms.Clipboard]::GetFileDropList())))`;

// No filenames in PowerShell code or its command line. A counted UTF-8 stream
// keeps long selections and quotes intact and rejects a truncated pipe.
const WRITE = CLIPBOARD + `$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false,$true))
$items = $reader.ReadToEnd().Split([char]0)
if ($items.Length -lt 3 -or $items[-1] -ne '' -or [int]$items[0] -ne ($items.Length - 2)) { exit 1 }
$files = New-Object System.Collections.Specialized.StringCollection
$files.AddRange($items[1..($items.Length - 2)])
[System.Windows.Forms.Clipboard]::SetFileDropList($files)
[Console]::Out.Write('true')`;

export async function readClipboard(distro) {
  try {
    const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", READ], { timeout: 10000 });
    if (result.code !== 0) throw Error("The Windows clipboard could not be read.");
    return guestPaths(JSON.parse(result.stdout), distro);
  } catch (e) { return { error: String(e.message ?? e) }; }
}

export async function writeClipboard(paths, distro) {
  try {
    const files = await translate(paths, distro, true);
    if (!files.length) throw Error("Select at least one file to copy.");
    const pipe = 'script=$1; shift; printf "%s\\000" "$#" "$@" | powershell.exe -NoProfile -NonInteractive -STA -Command "$script"';
    const result = await exec("sh", ["-c", pipe, "loopy-clipboard", WRITE, ...files], { timeout: 10000 });
    if (result.code !== 0 || result.stdout.trim() !== "true") throw Error("The Windows clipboard did not accept the files.");
    return {};
  } catch (e) { return { error: String(e.message ?? e) }; }
}
