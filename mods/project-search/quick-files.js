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

const boundary = "/._ -";

// Only split the path at its final slash when some part of the word
// matched. A directory can contain the word before the filename does.
function score(path, word, floor, positions) {
  const first = path.indexOf(word);
  if (first >= 0) {
    if (path === word) return 1400;
    const base = path.lastIndexOf("/") + 1;
    const at = first < base ? path.indexOf(word, base) : first;
    if (at < 0) return 600;
    if (at === base) return path.length === base + word.length ? 1250 : 1000;
    return boundary.includes(path[at - 1]) ? 900 : 800;
  }
  // The caller has already subtracted the recent-file bonus from the cut.
  if (word.length === 1 || floor > 500) return -1;
  let next = 0;
  for (let i = 0; i < word.length; i++) {
    const found = path.indexOf(word[i], next);
    if (found < 0) return -1;
    positions[i] = found;
    next = found + 1;
  }
  const base = path.lastIndexOf("/") + 1;
  let points = 0;
  for (let i = 0; i < word.length; i++) {
    const found = positions[i];
    if (!found || boundary.includes(path[found - 1])) points += 6;
    if (i && found === positions[i - 1] + 1) points += 3;
    if (found >= base) points += 2;
  }
  return Math.min(500, points);
}

const compare = (a, b) => b.points - a.points || a.path.length - b.path.length ||
  (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// A listing is replaced on refresh. Normalize lazily, so showing recent
// files and cancelling a partial scan never need to prepare the whole tree.
const normalized = new WeakMap();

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
  let index = normalized.get(files);
  if (!index) {
    index = { paths: [], lower: [] };
    normalized.set(files, index);
  }
  const { paths, lower } = index, positions = [];
  const best = [], single = words.length === 1, ranked = recentRank.size > 0;
  let worst;
  for (let i = 0; i < files.length; i++) {
    if (i && i % 3072 === 0) {
      if (best.length > limit) {
        best.sort(compare);
        best.length = limit;
        worst = best[limit - 1];
      }
      if (!await pause()) return null;
    }
    const path = files[i];
    if (paths[i] !== path) {
      paths[i] = path;
      lower[i] = path.toLowerCase();
    }
    const bonus = ranked ? recentRank.get(path) ?? 0 : 0;
    let points = score(lower[i], words[0], single && worst ? worst.points - bonus : 0, positions);
    if (points < 0) continue;
    if (!single) {
      for (let j = 1; j < words.length; j++) {
        const n = score(lower[i], words[j], 0, positions);
        if (n < 0) { points = -1; break; }
        points += n;
      }
      if (points < 0) continue;
    }
    points += bonus;
    // Results below the last batch's cut cannot re-enter the top list.
    if (worst && points < worst.points) continue;
    const row = { path, points };
    if (!worst || compare(row, worst) < 0) best.push(row);
  }
  return best.sort(compare).slice(0, limit).map(row => row.path);
}
