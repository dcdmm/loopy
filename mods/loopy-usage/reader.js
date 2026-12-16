// The helper lives in Herdr's Windows home. Run it in the terminal's environment.
import { appHome, exec, settings, window as app } from "herdr";

export function environment() {
  const wsl = settings()?.wsl;
  return wsl ? "WSL · " + wsl : app()?.platform === "windows" ? "Windows" : "Local";
}

async function runtime() {
  let path = appHome().replace(/\\/g, "/") + "/mods/loopy-usage";
  const wsl = settings()?.wsl;
  if (wsl && /^[A-Za-z]:\//.test(path)) {
    const r = await exec("wslpath", ["-u", path], { timeout: 4000 });
    if (r.code !== 0 || !r.stdout.trim().startsWith("/")) throw Error("path");
    path = r.stdout.trim();
  }
  const native = app()?.platform === "windows" && !wsl;
  const candidates = native ? [["py", "-3"], ["python"], ["python3"]] : [["python3"], ["python"]];
  for (const [command, ...pre] of candidates) {
    try {
      const result = await exec(command, [...pre, "-I", "-B", "-c", "import sys; sys.exit(sys.version_info < (3,9))"], { timeout: 5000 });
      if (result.code === 0) return { command, args: [...pre, "-I", "-B"], path };
    } catch { /* try the next Python launcher */ }
  }
  return null;
}

export async function checkQuotaOnce(id, context) {
  try {
    context.runtime ??= runtime();
    const py = await context.runtime;
    if (!py) { context.runtime = null; return { error: "python" }; }
    const result = await exec(py.command, [...py.args, py.path + "/limits.py", id, "--once"], { timeout: 28000 });
    if (result.code === 0) return JSON.parse(result.stdout);
  } catch { context.runtime = null; }
  return { error: "offline" };
}
