import { appHome, checking, exec, readTextFile, settings, window } from "herdr";
import { walk } from "./tree.js";

// NUL framing preserves whitespace, quotes and newlines in filenames. A
// rename has a second pathname, but is only one file in both Git formats.
export function parseStatus(output) {
  const fields = output.split("\0");
  const info = { files: 0 };
  for (let i = 0; i < fields.length; ++i) {
    const field = fields[i];
    if (field.startsWith("# branch.oid ")) info.initial = field.endsWith("(initial)");
    else if (field.startsWith("# branch.head ")) info.branch = field.slice(14);
    else if (field.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(field);
      if (match) [info.ahead, info.behind] = [+match[1], +match[2]];
    } else if (/^[12u?] /.test(field)) {
      info.files++;
      if (field.startsWith("2 ")) ++i;
    }
  }
  return info;
}

export function parseNumstat(output) {
  const fields = output.split("\0");
  let added = 0, removed = 0;
  for (let i = 0; i < fields.length; ++i) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(fields[i]);
    if (!match) continue;
    if (match[0] === fields[i]) i += 2;
    if (match[1] !== "-") added += +match[1];
    if (match[2] !== "-") removed += +match[2];
  }
  return { added, removed };
}

async function changes(cwd) {
  if (!cwd) return null;
  const git = args => exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never", ...args], { on: null, cwd, timeout: 4500 });
  const status = await git(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]);
  if (status.code) return /not a git repository/i.test(status.stderr) ? { plain: true } : null;
  const info = parseStatus(status.stdout);
  if (!info.files) return { ...info, added: 0, removed: 0 };
  // Net tracked changes (index + working tree). Untracked files count as files
  // only. No reading file bodies in the mod and no fetching an upstream.
  const diff = await git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z",
    info.initial ? "--cached" : "HEAD", "--"]).catch(() => null);
  return diff?.code === 0 ? { ...info, ...parseNumstat(diff.stdout) } : info;
}

export function processIds(project) {
  const ids = new Set();
  walk(project.children, node => {
    if (node.space) return false; // a linked checkout owns its own measurements
    if (Number.isSafeInteger(node.pid) && node.pid > 1 && node.pid <= 2147483647) ids.add(node.pid);
  });
  return [...ids].sort((a, b) => a - b);
}

async function sample(ids) {
  if (!ids.length) return null;
  const windows = window()?.platform === "windows" && !settings().wsl;
  const path = appHome() + "/mods/loopy-projects/resources." + (windows ? "ps1" : "py");
  const code = await readTextFile(path);
  if (!code) return null;
  // Only the validated numeric ids above enter the PowerShell expression.
  const result = windows
    ? await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `& { ${code}\n} -Roots @(${ids.join(",")})`], { on: null, timeout: 8000 })
    : await exec("python3", ["-I", "-B", "-S", "-c", code, ...ids.map(String)], { on: null, timeout: 3000 });
  return result.code === 0 && result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

// Created for a visible card only. Bound memory and keep results tied to
// their checkout/process set if a user switches folders during an async read.
export class Details {
  cache = new Map();

  entry(project) {
    const entry = this.cache.get(project.key);
    if (entry?.folder === project.folder && entry?.branch === project.branch) return entry;
    return null;
  }

  load(project, cx) {
    if (checking() || project.space.machine) return;
    const ids = processIds(project);
    const previous = this.entry(project), at = Date.now();
    if (previous && previous.pids === ids.join(",") && (previous.busy || at - previous.at < 5000)) return;
    const entry = { folder: project.folder, branch: project.branch, pids: ids.join(","), at, busy: 2 };
    this.cache.delete(project.key);
    if (this.cache.size >= 12) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(project.key, entry);
    for (const [key, read] of [["git", () => changes(project.folder)], ["resources", () => sample(ids)]]) {
      cx.spawn(async cx => {
        try { entry[key] = await read(); } catch { entry[key] = null; }
        if (--entry.busy === 0) entry.at = Date.now();
        if (this.cache.get(project.key) === entry) cx.notify();
      });
    }
  }
}
