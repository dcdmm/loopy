// Windows clipboard files and images, shared by native Windows and WSL. Keep Linux
// paths inside Files and translate a complete selection before copying.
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
// A cut is still a regular file copy to other applications. Check only the
// presence of our private format, never deserialize arbitrary clipboard data.
// Bind the Files panel's temporary intent to this exact clipboard revision.
const MARK = "Loopy.Files.Cut";
const SEQUENCE = `Add-Type -Namespace Loopy -Name Clipboard -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();'`;
export const CUT_WRITE = `${SEQUENCE}
$data = [System.Windows.Forms.DataObject]::new()
$data.SetFileDropList($files)
$data.SetData('${MARK}', $false, [IO.MemoryStream]::new([byte[]]@(1)))
[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)
[Console]::Out.Write([Loopy.Clipboard]::GetClipboardSequenceNumber())`;

const READ = CLIPBOARD + `$data = [System.Windows.Forms.Clipboard]::GetDataObject()
$cut = $null -ne $data -and $data.GetDataPresent('${MARK}', $false)
$paths = @()
if (!$cut -and $null -ne $data) { $paths = @($data.GetFileDropList()) }
if ($cut -or (!$paths.Count -and $null -ne $data -and $data.ContainsImage())) {
  ${SEQUENCE}
  $revision = [Loopy.Clipboard]::GetClipboardSequenceNumber()
  $data = [System.Windows.Forms.Clipboard]::GetDataObject()
  if (!$revision -or $null -eq $data -or $cut -ne $data.GetDataPresent('${MARK}', $false)) { exit 1 }
  $paths = @($data.GetFileDropList())
  if ($cut -and $paths.Count) {
    $result = @{paths=$paths;cutToken=[string]$revision}
  } elseif (!$cut -and !$paths.Count -and $data.ContainsImage()) {
    $result = @{imageToken=[string]$revision}
  } else { exit 1 }
  if ($revision -ne [Loopy.Clipboard]::GetClipboardSequenceNumber()) { exit 1 }
  [Console]::Out.Write((ConvertTo-Json -Compress -InputObject $result))
} else {
  [Console]::Out.Write((ConvertTo-Json -Compress -InputObject $paths))
}`;

// No filenames in PowerShell code or its command line. A counted UTF-8 stream
// keeps long selections and quotes intact and rejects a truncated pipe.
const WRITE = CLIPBOARD + `$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false,$true))
$items = $reader.ReadToEnd().Split([char]0)
if ($items.Length -lt 3 -or $items[-1] -ne '' -or [int]$items[0] -ne ($items.Length - 2)) { exit 1 }
$files = New-Object System.Collections.Specialized.StringCollection
$files.AddRange($items[1..($items.Length - 2)])
`;

const revision = value => typeof value === "string" && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 0xffffffff;

export function cutResult(result) {
  const cutToken = result.stdout?.trim();
  return result.code === 0 && revision(cutToken) ? { cutToken } : { error: "The Windows clipboard did not accept the cut." };
}

export async function readWindowsClipboard() {
  try {
    const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", READ], { timeout: 10000 });
    if (result.code !== 0) throw Error("The Windows clipboard could not be read.");
    const value = JSON.parse(result.stdout);
    if (Array.isArray(value)) return { paths: value };
    if (revision(value?.imageToken) && Object.keys(value).length === 1)
      return { paths: [], imageToken: value.imageToken };
    if (!Array.isArray(value?.paths) || !value.paths.length || !revision(value.cutToken)) throw Error(INVALID);
    return { paths: value.paths, cutToken: value.cutToken };
  } catch (e) { return { error: String(e.message ?? e) }; }
}

export async function readClipboard(distro) {
  const data = await readWindowsClipboard();
  if (data.error || data.imageToken) return data;
  const result = await guestPaths(data.paths, distro);
  if (data.cutToken && result.paths) result.cutToken = data.cutToken;
  return result;
}

// Save only after the panel rechecks the active project. The revision binds
// this read to the original paste. Only the filename crosses Herdr's stdout
// limit, even when the PNG is larger than 8 MiB.
const SAVE_IMAGE = CLIPBOARD + `${SEQUENCE}
if ($revision -ne [Loopy.Clipboard]::GetClipboardSequenceNumber()) { exit 19 }
$data = [System.Windows.Forms.Clipboard]::GetDataObject()
if ($null -eq $data -or $data.GetDataPresent('${MARK}', $false) -or $data.GetFileDropList().Count -or !$data.ContainsImage()) { exit 19 }
$image = $data.GetImage()
if ($null -eq $image) { exit 18 }
try {
  if ($revision -ne [Loopy.Clipboard]::GetClipboardSequenceNumber()) { exit 19 }
  $temp = [IO.Path]::Combine($folder, '.loopy-paste-' + [guid]::NewGuid().ToString('N') + '.tmp')
  $stream = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
  try {
    try { $image.Save($stream, [Drawing.Imaging.ImageFormat]::Png) }
    finally { $stream.Dispose() }
    for ($i = 0; $i -lt 10000; $i++) {
      $name = if ($i) { "image-$i.png" } else { 'image.png' }
      $target = [IO.Path]::Combine($folder, $name)
      try { [IO.File]::Move($temp, $target) }
      catch [IO.IOException] {
        if ([IO.File]::Exists($target) -or [IO.Directory]::Exists($target)) { continue }
        throw
      }
      $temp = $null
      [Console]::Out.Write($name)
      return
    }
    exit 17
  } finally { if ($temp) { [IO.File]::Delete($temp) } }
} finally { $image.Dispose() }`;

export async function saveClipboardImage(token, directory, distro, current) {
  if (!revision(token)) return { error: "Invalid image revision." };
  try {
    // Translate the existing parent only. No screenshot is staged outside it.
    const folder = distro ? (await translate([directory], distro, true))[0] : windowsPath(directory, "");
    if (current && !current()) return { error: "The destination changed." };
    const literal = folder.replace(/['‘’‚‛]/g, "$&$&");
    const script = `$folder = '${literal}'; $revision = [uint32]${token}\n${SAVE_IMAGE}`;
    const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { timeout: 30000 });
    if (result.code === 19) return { error: "The clipboard changed. Copy the screenshot again." };
    if (result.code === 17) return { error: "No free image name was found." };
    const name = result.stdout.trim();
    if (result.code !== 0 || !/^image(?:-[1-9]\d{0,3})?\.png$/.test(name))
      return { error: "Could not save the clipboard image as PNG." };
    return { name };
  } catch (e) { return { error: String(e.message ?? e) }; }
}

export async function writeClipboard(paths, distro, cut = false) {
  try {
    const files = await translate(paths, distro, true);
    if (!files.length) throw Error("Select at least one file to copy.");
    const pipe = 'script=$1; shift; printf "%s\\000" "$#" "$@" | powershell.exe -NoProfile -NonInteractive -STA -Command "$script"';
    const script = WRITE + (cut ? CUT_WRITE : "[System.Windows.Forms.Clipboard]::SetFileDropList($files)\n[Console]::Out.Write('true')");
    const result = await exec("sh", ["-c", pipe, "loopy-clipboard", script, ...files], { timeout: 10000 });
    if (cut) return cutResult(result);
    if (result.code !== 0 || result.stdout.trim() !== "true") throw Error("The Windows clipboard did not accept the files.");
    return {};
  } catch (e) { return { error: String(e.message ?? e) }; }
}
