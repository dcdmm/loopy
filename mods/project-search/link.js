// Herdr has already resolved the terminal's cwd, file URI and diagnostic
// suffix. Don't turn arbitrary terminal output or an unverified URI into a path.
import { openEditor, position } from "./jump.js";
import { sh } from "./sh.js";

export async function handleLink({ link, source }) {
  if (link.kind !== "file" || !link.path || !source?.tab) return "pass";
  const path = /^[a-z]:[\\/]|^\\\\/i.test(link.path) ? link.path.replace(/\\/g, "/") : link.path;
  // Let the native opener keep directories, executables and archives.
  if (/\.(?:exe|dll|msi|dmg|app|zip|7z|rar|tar|tgz|gz|bz2|xz|jar|iso)$/i.test(path)) return "pass";
  const on = source.machine ?? null;
  const file = await sh(["-c", 'test -f "$1"', "loopy-link", path], { on, timeout: 3000 }).catch(() => null);
  if (file?.code !== 0) return "pass";
  return openEditor(source, path, on, position(link.line, link.column)) ? "handled" : "pass";
}
