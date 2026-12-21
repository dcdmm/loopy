// Windows clipboard access stays in one short-lived process. Herdr's exec has
// no interactive stdin. Exchange only the proposed folder and a go/stop signal
// in the mod's data directory, never image bytes or clipboard contents.
import { appHome, exec } from "herdr";
import { randomUUID } from "crypto";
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

function powershell(gate, directory, distro) {
  const source = native(appHome() + "/mods/file-explorer/clipboard.cs");
  const folder = distro
    ? "[IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false,$true)).ReadToEnd()"
    : literal(directory);
  const script = `$ErrorActionPreference = 'Stop'
$folder = ${folder}
Add-Type -TypeDefinition ([IO.File]::ReadAllText(${literal(source)})) -ReferencedAssemblies System.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll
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
    const task = powershell(gate, directory, distro)
      .catch(() => ({ code: 1 })).finally(() => { finished = true; });
    while (!finished) {
      if (await fs.exists(gate + "/ready")) {
        const folder = await fs.readFile(gate + "/ready", "utf8");
        allowed = validate(folder) && current();
        await fs.writeFile(gate + (allowed ? "/go" : "/stop"), "");
        break;
      }
      await cx.sleep(12);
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
