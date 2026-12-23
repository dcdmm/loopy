// The sidebar, full graph and review pane share module memory. Only keep
// completed results here: a task owned by a closed view may never finish.
import { parseNumstat } from "./diff.js";
import { CONTEXT, DIFF, PATCH, sourceEnds } from "./review.js";

const recent = new Map();
const key = ({ root, on, source }, wsl) =>
  JSON.stringify([wsl ?? null, on ?? null, root, source.parent ?? null, source.sha]);

export function lookup(req, wsl) {
  return req.source.kind === "commit" ? recent.get(key(req, wsl)) : undefined;
}

// With renames disabled each raw record has one pathname. Git puts all
// raw records first, followed by the NUL-separated numstat entries.
export async function readFiles(git, source) {
  const [from, tip] = sourceEnds(source);
  const command = from ? DIFF : ["diff-tree", "--root", "-r", "--no-commit-id", ...DIFF.slice(1)];
  const r = await git([...command, "--raw", "--numstat", "-z", ...(from ? [from] : []), tip, "--"]);
  if (r.code || (r.stdout && !r.stdout.endsWith("\0"))) throw new Error(r.stderr?.trim() || "Could not read changed files.");
  const fields = r.stdout.split("\0"), files = [];
  let i = 0;
  while (fields[i]?.startsWith(":")) {
    const mark = fields[i++].slice(-1);
    files.push({ path: fields[i++], mark: mark === "T" ? "M" : mark });
  }
  const counts = parseNumstat(fields.slice(i).join("\0"));
  if (fields.length !== 3 * files.length + 1 || files.some(f => !counts[f.path]))
    throw new Error("Incomplete changed file list.");
  for (const file of files) Object.assign(file, counts[file.path]);
  return files;
}

export function remember(req, wsl, files, git, cx) {
  if (req.source.kind !== "commit" || !files?.length || files.length > 1500) return;
  const id = key(req, wsl);
  if (recent.has(id)) return;
  const entry = { files, patches: new Map() };
  if (recent.size >= 8) recent.delete(recent.keys().next().value);
  recent.set(id, entry);

  // One background read amortizes the Windows/WSL launch over small text
  // commits. Large changes and remote repositories stay on demand.
  if (!cx || !wsl || req.on || files.length > 24 || files.some(f => f.binary)
    || files.reduce((sum, f) => sum + f.add + f.del, 0) > 1000) return;
  const [from, tip] = sourceEnds(req.source);
  if (!from) return;
  cx.spawn(async () => {
    try {
      const r = await git(["-c", "core.quotePath=false", ...PATCH, "-U" + CONTEXT, from, tip, "--"]);
      if (r.code || r.stdout.length > 512 * 1024 || !r.stdout.endsWith("\n")) return;
      const parts = r.stdout.split(/^(?=diff --git )/m);
      if (parts.length !== files.length) return;
      for (let i = 0; i < files.length; i++) {
        const path = files[i].path;
        // Quoted names or unexpected headers fall back to a literal single-file read.
        if (parts[i].startsWith("diff --git a/" + path + " b/" + path + "\n")) entry.patches.set(path, parts[i]);
      }
    } catch { /* The pane can always read the selected file itself. */ }
  });
}
