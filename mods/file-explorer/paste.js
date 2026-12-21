// Windows clipboard access stays in one short-lived process. Herdr's exec has
// no interactive stdin. Exchange only the proposed folder and a go/stop signal
// in the mod's data directory, never image bytes or clipboard contents.
import { appHome, exec } from "herdr";
import { createHash, randomUUID } from "crypto";
import * as fs from "fs/promises";

const literal = text => "'" + text.replace(/['‘’‚‛]/g, "$&$&") + "'";
const native = path => path.replace(/\//g, "\\").replace(/^\\\\\?\\(?=[a-z]:)/i, "");

// Respect custom mounts. Require an exact round trip before allowing an image
// write. An unrepresentable folder must still allow normal file-list reads.
const FOLDER = `
folder=
if [ -n "$1" ] && [ -d "$1" ]; then
  path=$(wslpath -w "$1") && back=$(wslpath -u "$path") && [ "$back" = "$1" ] && folder=$path
fi
shift
`;

// Only use an install-time build of the shipped reader. A missing compiler,
// stale install, or a different file with the same name uses PowerShell.
async function installedHelper() {
  const home = appHome(), name = "loopy/clipboard.exe";
  try {
    const { files, clipboard } = JSON.parse(await fs.readFile(home + "/.loopy-files.json", "utf8"));
    if (!clipboard || clipboard !== files["mods/file-explorer/clipboard.cs"] || !files[name]) return null;
    const file = home + "/" + name;
    const bytes = await fs.readFile(file);
    if (!bytes.length) return null;
    // Herdr 0.1.21's crypto bridge hashes Uint8Array as empty. Its byte
    // array input works, while standard implementations accept typed arrays.
    const hash = data => createHash("sha256").update(data).digest("hex");
    let actual;
    try { actual = hash(Array.from(bytes)); }
    catch { actual = hash(bytes); }
    return actual === files[name] ? native(file) : null;
  } catch { return null; }
}

async function run(gate, directory, distro, current) {
  const tool = await installedHelper();
  if (!current()) return { code: 20 };
  if (tool) {
    // A declined request, failed write or lost reply must never be replayed.
    // Only fall back when the helper could not start.
    let result;
    try {
      result = distro
        ? await exec("sh", ["-c", FOLDER + 'tool=$(wslpath -u "$1") || exit 127; exec "$tool" "$2" "$folder"',
          "loopy-paste", directory, tool, native(gate)], { timeout: 30000 })
        : await exec(tool, [native(gate), directory], { timeout: 30000 });
    } catch { result = { code: 127 }; }
    if (![126, 127].includes(result.code) || await fs.exists(gate + "/ready")) return result;
    if (!current()) return { code: 20 };
  }
  return powershell(gate, directory, distro);
}

function powershell(gate, directory, distro) {
  const source = native(appHome() + "/mods/file-explorer/clipboard.cs");
  const folder = distro
    ? "[IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false,$true)).ReadToEnd()"
    : literal(directory);
  const script = `$ErrorActionPreference = 'Stop'
$folder = ${folder}
try {
  Add-Type -TypeDefinition ([IO.File]::ReadAllText(${literal(source)})) -ReferencedAssemblies System.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll
} catch {
  # Keep ordinary file-list copies working even when compilation is disabled.
  # Never treat an unverified cut as an ordinary paste.
  Add-Type -AssemblyName System.Windows.Forms
  $data = [System.Windows.Forms.Clipboard]::GetDataObject()
  if ($null -eq $data -or $data.GetDataPresent('Loopy.Files.Cut', $false)) { exit 1 }
  $files = @($data.GetFileDropList())
  if (!$files.Count -and $data.ContainsImage()) { exit 1 }
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::Out.Write((ConvertTo-Json -Compress -InputObject $files))
  exit 0
}
exit ([LoopyPaste]::Main([string[]]@(${literal(native(gate))}, $folder)))`;
  const args = ["-NoProfile", "-NonInteractive", "-STA", "-Command", script];
  if (!distro) return exec("powershell.exe", args, { timeout: 30000 });
  return exec("sh", ["-c", FOLDER + 'printf %s "$folder" | powershell.exe "$@"',
    "loopy-paste", directory, ...args], { timeout: 30000 });
}

const errors = {
  17: "No free image name was found.",
  18: "Could not save the clipboard image as PNG.",
  19: "The clipboard changed. Copy the screenshot again.",
  20: "Windows cannot address the selected folder or the destination changed.",
};

export async function paste(directory, distro, current, cx, validate) {
  const base = appHome() + "/data/file-explorer";
  const gate = base + "/paste-" + randomUUID();
  await fs.mkdir(base, { recursive: true });
  await fs.mkdir(gate);
  try {
    if (!current()) throw Error(errors[20]);
    let finished = false, allowed = false;
    const task = run(gate, directory, distro, current)
      .catch(() => ({ code: 1 })).finally(() => { finished = true; });
    while (!finished) {
      if (await fs.exists(gate + "/ready")) {
        const folder = await fs.readFile(gate + "/ready", "utf8");
        allowed = validate(folder) && current();
        await fs.writeFile(gate + (allowed ? "/go" : "/stop"), "");
        break;
      }
      await cx.sleep(8);
    }
    const result = await task;
    if (result.code !== 0) throw Error(errors[result.code] ?? "The Windows clipboard could not be read.");
    const value = JSON.parse(result.stdout);
    if (allowed !== !!value?.imageName) throw Error("Unexpected clipboard response.");
    return value;
  } finally {
    for (const name of ["go", "stop", "ready", "ready.tmp"])
      await fs.unlink(gate + "/" + name).catch(() => {});
    await fs.rmdir(gate).catch(() => {});
  }
}
