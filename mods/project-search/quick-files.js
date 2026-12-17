// The query can be a fuzzy filename, several path fragments, or a location
// copied from a diagnostic. A drive letter is never a line number.
export function parseLocation(value) {
  let path = value.trim();
  const match = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?):?$/i.exec(path);
  if (match) path = path.slice(0, match.index).trim();
  path = path.replace(/^(["'])(.*)\1$/, "$2").replace(/\\/g, "/").replace(/^\.\//, "");
  return { path, line: Number(match?.[1] ?? match?.[3]) || null, column: Number(match?.[2]) || null };
}

// Only translate an absolute path to a project-relative one if it belongs
// to this checkout. Keep identical suffixes in other roots out of the results.
export function relativePath(path, root, wsl) {
  if (wsl) {
    path = path.replace(/^([a-z]):\//i, (_, drive) => "/mnt/" + drive.toLowerCase() + "/");
    const unc = /^\/\/(?:wsl\$|wsl\.localhost)\/([^/]+)(\/.*)$/i.exec(path);
    if (unc && unc[1].toLowerCase() === wsl.toLowerCase()) path = unc[2];
  }
  if (!/^(?:[a-z]:)?\//i.test(path)) return path;
  const prefix = root.endsWith("/") ? root : root + "/";
  const windows = /^[a-z]:\//i.test(root) || root.startsWith("//");
  const same = windows ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix);
  return same ? path.slice(prefix.length) : null;
}

const boundary = /[\/._ -]/;

// A whole path or filename always beats a prefix. Prefer adjacent letters
// and word starts (e.g. "qf" for "quick-files.js") over scattered characters.
function score(path, name, word) {
  if (path === word) return 1400;
  if (name === word) return 1250;
  if (name.startsWith(word)) return 1000;
  const at = name.indexOf(word);
  if (at > 0) return boundary.test(name[at - 1]) ? 900 : 800;
  if (path.includes(word)) return 600;
  let next = 0, points = 0;
  for (let i = 0; i < word.length; i++) {
    const found = path.indexOf(word[i], next);
    if (found < 0) return -1;
    if (!found || boundary.test(path[found - 1])) points += 6;
    if (i && found === next) points += 3;
    if (found >= path.length - name.length) points += 2;
    next = found + 1;
  }
  return Math.min(500, points);
}

const compare = (a, b) => b.points - a.points || a.path.length - b.path.length ||
  (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// Yield between batches in large workspaces. A newer keystroke can retire a
// search before it updates the selection or submits a pending Enter.
export async function matches(files, query, recent, pause, limit = 200) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const recentRank = new Map(recent.map((path, i) => [path, recent.length - i]));
  if (!words.length) {
    const first = new Set(recent);
    for (const path of files) {
      if (first.size >= limit) break;
      first.add(path);
    }
    return [...first];
  }
  const best = [];
  for (let i = 0; i < files.length; i++) {
    if (i && i % 3072 === 0) {
      best.sort(compare);
      if (best.length > limit) best.length = limit;
      if (!await pause()) return null;
    }
    const path = files[i], lower = path.toLowerCase(), name = lower.slice(lower.lastIndexOf("/") + 1);
    let points = recentRank.get(path) ?? 0;
    for (const word of words) {
      const n = score(lower, name, word);
      if (n < 0) { points = -1; break; }
      points += n;
    }
    if (points >= 0) best.push({ path, points });
  }
  return best.sort(compare).slice(0, limit).map(row => row.path);
}
