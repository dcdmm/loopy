// What a diff from git says, as rows to draw: one under the other, or side by side, with the
// words that changed inside a changed line.
//
// Nothing here touches the app, so it runs under `node`: test a change to it there, against
// what a real `git diff` prints.

import { widen } from "./wrap.js";

// The most lines of one file's diff that are kept, and the longest line.
export const MOST = 6000, LONG = 2000;

// Text draws a tab as nothing: each is padded to the next 4-column stop.
export const untab = (text) => (text.includes("\t") ? text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4)) : text);
export const showLine = (text) => untab(text.length > LONG ? `${text.slice(0, LONG)}…` : text);

// A file's diff as git prints it: { hunks, binary, cut }. A hunk is { old, next (the line
// numbers it starts at), note (what git says after the @@), lines: [{ kind: " " | "+" | "-",
// text }] }. `cut`: the diff was longer than MOST lines.
export function parse(text, originals = false, capture = false) {
  const out = { hunks: [], binary: false, cut: false, conflict: false, oldBlob: null, header: [] };
  let hunk = null, count = 0;
  for (const line of text.split("\n")) {
    // A file with Windows line ends: the \r is not something to show.
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    // A file in conflict is compared with both sides at once: not a diff this can draw.
    if (raw.startsWith("@@@")) { out.conflict = true; continue; }
    if (raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(raw);
      if (!m) continue;
      hunk = { old: Number(m[1]), oldCount: Number(m[2] ?? 1), next: Number(m[3]), nextCount: Number(m[4] ?? 1), note: m[5], lines: [] };
      if (capture) hunk.patch = [line];
      out.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) out.binary = true;
      const index = /^index ([a-f0-9]+)\.\.[a-f0-9]+/.exec(raw);
      if (index && /[1-9a-f]/.test(index[1])) out.oldBlob = index[1];
      if (capture && line) out.header.push(line);
      continue;
    }
    const kind = raw[0];
    // "\ No newline at end of file" is about the line before it, and is not a line.
    if (line === "\\ No newline at end of file") hunk.patch?.push(line);
    if (kind !== " " && kind !== "+" && kind !== "-") continue;
    if (++count > MOST) { out.cut = true; break; }
    const body = raw.slice(1);
    hunk.patch?.push(line);
    hunk.lines.push({ kind, text: showLine(body), ...(originals && body.length <= LONG ? { original: body } : {}) });
  }
  return out;
}

// How many lines a parsed diff adds and removes: { add, del }.
export function counts(d) {
  let add = 0, del = 0;
  for (const h of d.hunks ?? []) for (const l of h.lines) { if (l.kind === "+") add++; else if (l.kind === "-") del++; }
  return { add, del };
}

// A file git doesn't have yet, as one hunk of added lines.
export function added(text) {
  const all = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const lines = all.slice(0, MOST).map((l) => ({ kind: "+", text: showLine(l) }));
  return { hunks: text ? [{ old: 0, oldCount: 0, next: 1, nextCount: all.length, note: "", lines }] : [], binary: false, cut: all.length > MOST };
}

// Use the patch Git printed, including tabs, CRLF and the missing-newline marker.
// For a modification, carry only the text headers so chmod stays a separate change.
export function hunkPatch(parsed, index) {
  const { hunks, cut, binary, conflict, header } = parsed;
  const hunk = hunks[index];
  if (cut || binary || conflict || !hunk?.patch?.length || !header[0]?.startsWith("diff --git ")) return null;
  const modes = header.flatMap((line) => /^(?:(?:old|new|new file|deleted file) mode |index [a-f0-9]+\.\.[a-f0-9]+ )(\d{6})$/.exec(line)?.slice(1) ?? []);
  if (!modes.length || modes.some((mode) => mode !== "100644" && mode !== "100755")) return null;
  const fileMode = header.find((line) => /^(new|deleted) file mode /.test(line));
  if (fileMode && (hunks.length !== 1 || (hunk.oldCount && hunk.nextCount))) return null;
  const paths = header.filter((line) => line.startsWith("--- ") || line.startsWith("+++ "));
  if (paths.length !== 2) return null;
  const patch = [header[0], ...(fileMode ? [fileMode] : []), ...paths, ...hunk.patch].join("\n") + "\n";
  // exec has no stdin. A shell on the checkout's machine pipes this one argument to Git.
  return patch.length <= 20000 && !/[\0\ufffd]/.test(patch) ? patch : null;
}

// A hunk can contain independent edits separated by unchanged lines. For a
// partial patch use the index version as context for every unselected edit.
// When unstaging, that is the '+' side and Git applies the patch in reverse.
export function changePatch(patch, selected, reverse = false) {
  if (!patch || !Number.isInteger(selected) || selected < 0) return null;
  const lines = patch.split("\n");
  const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[3]);
  if (!header || !lines[1].startsWith("--- ") || !lines[2].startsWith("+++ ")) return null;
  const body = [];
  let edit = -1, changing = false, kept = false, left = 0, right = 0;
  for (const line of lines.slice(4, -1)) {
    const kind = line[0];
    if (kind === "\\") {
      if (kept) body.push(line);
      continue;
    }
    if (![" ", "+", "-"].includes(kind)) return null;
    if (kind !== " " && !changing) edit++;
    changing = kind !== " ";
    const context = changing && edit !== selected;
    kept = !context || kind === (reverse ? "+" : "-");
    if (!kept) continue;
    body.push(context ? " " + line.slice(1) : line);
    if (context || kind !== "+") left++;
    if (context || kind !== "-") right++;
  }
  if (selected > edit || edit < 1) return null;
  if ((reverse ? right : left) !== Number((reverse ? header[4] : header[2]) ?? 1)) return null;
  const start = reverse ? header[3] : header[1];
  return [...lines.slice(0, 3), `@@ -${start},${left} +${start},${right} @@`, ...body, ""].join("\n");
}

// The lines of a hunk in groups: runs of unchanged lines, and changes as the lines taken out
// with the lines put in their place.
function groups(hunk) {
  const out = [];
  let old = hunk.old, next = hunk.next, i = 0;
  const lines = hunk.lines;
  while (i < lines.length) {
    if (lines[i].kind === " ") {
      out.push({ same: { text: lines[i].text, old: old++, next: next++ } });
      i++;
      continue;
    }
    const del = [], add = [];
    while (i < lines.length && lines[i].kind === "-") del.push({ text: lines[i++].text, n: old++ });
    while (i < lines.length && lines[i].kind === "+") add.push({ text: lines[i++].text, n: next++ });
    out.push({ del, add });
  }
  return out;
}

// An inserted line above an edit should leave a blank on the left, not
// misalign every subsequent pair. Bound the dynamic program for big rewrites.
const ALIGN_LIMIT = 1600;
function align(del, add, ignoreWhitespace = false) {
  const m = del.length, n = add.length;
  if (!m || !n || (!ignoreWhitespace && m === n) || m * n > ALIGN_LIMIT) {
    return Array.from({ length: Math.max(m, n) }, (_, i) => [del[i], add[i]]);
  }
  const keys = line => new Set(line.text.slice(0, 400).match(/[\p{L}\p{N}_]+/gu));
  const left = del.map(keys), right = add.map(keys);
  const stride = n + 1, score = new Float64Array((m + 1) * stride);
  const path = new Uint8Array(score.length);
  for (let a = m - 1; a >= 0; a--) for (let b = n - 1; b >= 0; b--) {
    const k = a * stride + b;
    let common = 0;
    for (const token of left[a]) if (right[b].has(token)) common++;
    const same = ignoreWhitespace && del[a].key != null && del[a].key === add[b].key;
    const together = (same ? 3 : 0.08 + 2 * common / Math.max(1, left[a].size + right[b].size)) + score[k + stride + 1];
    const remove = score[k + stride], insert = score[k + 1];
    score[k] = Math.max(together, remove, insert);
    path[k] = score[k] === together ? 0 : remove > insert ? 1 : 2;
  }
  let a = 0, b = 0;
  const pairs = [];
  while (a < m || b < n) {
    const action = a === m ? 2 : b === n ? 1 : path[a * stride + b];
    pairs.push([action === 2 ? null : del[a++], action === 1 ? null : add[b++]]);
  }
  return pairs;
}

// A range of unchanged lines immediately before a hunk, in both revisions.
function gap(hunks, i) {
  const hunk = hunks[i], before = hunks[i - 1];
  const old = before ? before.old + Math.max(1, before.oldCount) : 1;
  const next = before ? before.next + Math.max(1, before.nextCount) : 1;
  const count = Math.min(hunk.old + Number(hunk.oldCount === 0) - old, hunk.next + Number(hunk.nextCount === 0) - next);
  return count > 0 ? { kind: "gap", hunk: i, old, next, count } : null;
}

function heading(rows, hunks, i, expanded, same) {
  const area = gap(hunks, i);
  if (area) {
    const lines = expanded?.get(i) ?? [];
    if (lines.length < area.count) rows.push({ ...area, action: "show", showing: lines.length });
    if (lines.length) rows.push({ ...area, action: "hide", showing: lines.length });
    const skipped = area.count - lines.length;
    lines.forEach((text, j) => rows.push(same({ text, old: area.old + skipped + j, next: area.next + skipped + j })));
  }
  const { old, next, note } = hunks[i];
  rows.push({ kind: "hunk", hunk: i, old, next, note });
}

const unifiedSame = (line) => ({ kind: " ", ...line });
const splitSame = (line) => ({ left: { n: line.old, text: line.text, kind: " " }, right: { n: line.next, text: line.text, kind: " " } });

// Never infer equality from a truncated line or a decoding replacement.
function whitespaceKey(line) {
  return line.text.length > LONG || line.text.includes("\ufffd") ? null : line.text.replace(/\s+/gu, "");
}

// A single insertion in a reformatted file can offset thousands of pairs.
// Anchor large runs on unique normalized lines, keeping the alignment table bounded.
function alignContent(del, add) {
  if (del.length * add.length <= ALIGN_LIMIT) return align(del, add, true);
  const positions = new Map();
  add.forEach(({ key }, i) => positions.set(key, positions.has(key) ? -1 : i));
  const pairs = [];
  let left = 0, right = 0;
  const gap = (i, j) => {
    if (i === left && j === right) return;
    for (const pair of align(del.slice(left, i), add.slice(right, j), true)) pairs.push(pair);
  };
  for (let i = 0; i < del.length; i++) {
    const key = del[i].key;
    if (key == null) continue;
    const at = right + i - left;
    const j = key === add[at]?.key ? at : positions.get(key);
    if (j == null || j < right) continue;
    gap(i, j);
    pairs.push([del[i], add[j]]);
    left = i + 1;
    right = j + 1;
  }
  gap(del.length, add.length);
  return pairs;
}

// Align the nonblank lines first so an inserted blank cannot offset a whole rewrite.
// Keep blank lines in their original positions in whole-file mode.
function filteredPairs(del, add, whole) {
  for (const line of del) line.key = whitespaceKey(line);
  for (const line of add) line.key = whitespaceKey(line);
  const content = line => line.key !== "";
  const pairs = alignContent(del.filter(content), add.filter(content));
  if (!whole) return pairs;
  const out = [];
  let i = 0, j = 0;
  const blanks = () => {
    while (del[i]?.key === "" || add[j]?.key === "")
      out.push([del[i]?.key === "" ? del[i++] : null, add[j]?.key === "" ? add[j++] : null]);
  };
  for (const [a, b] of pairs) {
    blanks();
    out.push([a, b]);
    if (a) i++;
    if (b) j++;
  }
  blanks();
  return out;
}

// Both layouts use the same pairing and original hunk indices. Only the display
// changes: patch construction, review anchors and viewed hashes use the raw hunks.
export function displayRows(d, expanded, ignoreWhitespace = false) {
  const unified = [], split = [], hiddenWhitespace = new Set();
  const changed = pairs => {
    for (const [a, b] of pairs) if (a) unified.push({ kind: "-", old: a.n, text: a.text, pair: b?.text ?? null });
    for (const [a, b] of pairs) if (b) unified.push({ kind: "+", next: b.n, text: b.text, pair: a?.text ?? null });
    for (const [a, b] of pairs) {
      split.push({
        left: a ? { n: a.n, text: a.text, kind: "-", pair: b?.text ?? null } : null,
        right: b ? { n: b.n, text: b.text, kind: "+", pair: a?.text ?? null } : null,
      });
    }
  };
  d.hunks.forEach((hunk, i) => {
    const u = unified.length, s = split.length;
    heading(unified, d.hunks, i, expanded, unifiedSame);
    heading(split, d.hunks, i, expanded, splitSame);
    let visible = false;
    for (const { same, del, add } of groups(hunk)) {
      if (same) { unified.push(unifiedSame(same)); split.push(splitSame(same)); continue; }
      if (!ignoreWhitespace) { changed(align(del, add)); continue; }
      const pairs = filteredPairs(del, add, d.whole);
      if (del.some(l => l.key === "") || add.some(l => l.key === "")) hiddenWhitespace.add(i);
      let run = [];
      for (const [a, b] of pairs) {
        if (a?.key === "" || b?.key === "" || (a?.key != null && a.key === b?.key)) {
          hiddenWhitespace.add(i);
          if (run.length) { changed(run); run = []; }
          unified.push({ kind: " ", old: a?.n, next: b?.n, text: (b ?? a).text });
          split.push({ left: a ? { n: a.n, text: a.text, kind: " " } : null, right: b ? { n: b.n, text: b.text, kind: " " } : null });
        } else {
          visible = true;
          run.push([a, b]);
        }
      }
      if (run.length) changed(run);
    }
    if (!visible && hiddenWhitespace.has(i) && !d.whole && !d.cut) {
      unified.length = u;
      split.length = s;
    }
  });
  return { unified, split, hiddenWhitespace };
}

export const unified = (d, expanded) => displayRows(d, expanded).unified;
export const split = (d, expanded) => displayRows(d, expanded).split;

// The longest displayed line, in monospace cells.
export function widest(d) {
  let n = 0;
  for (const h of d.hunks) for (const l of h.lines) n = widen(n, l.text);
  return n;
}

// A line as words, the space between them, and every other character by itself (a whole
// one: `u` keeps the two halves of an emoji together).
const tokens = (text) => text.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/gu) ?? [];
// Longer lines than this are not compared word by word: the table below is the square of it.
const WORDS = 300;

// Which parts of `text` are not in `other`: [[start, end]], or null when the two lines have
// too little in common for that to say anything (then the whole line changed).
export function words(text, other, ignoreWhitespace = false) {
  if (other === null || other === undefined || text === other) return null;
  const a = tokens(text), b = tokens(other);
  if (!a.length || !b.length || a.length > WORDS || b.length > WORDS) return null;
  // The longest run of tokens both lines have, in order.
  const w = b.length + 1, table = new Uint16Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * w + j] = a[i] === b[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0, at = 0, kept = 0, total = 0;
  const mark = (from, to) => {
    const last = out[out.length - 1];
    if (last && last[1] === from) last[1] = to; else out.push([from, to]);
  };
  while (i < a.length) {
    const len = a[i].length, blank = !a[i].trim();
    if (j < b.length && a[i] === b[j]) { if (!blank) { kept += len; total += len; } i++; j++; }
    else if (j < b.length && table[i * w + j + 1] >= table[(i + 1) * w + j]) { j++; continue; }
    else { if (!blank || !ignoreWhitespace) mark(at, at + len); if (!blank) total += len; i++; }
    at += len;
  }
  // Too little in common: the marks would be most of the line, and say nothing.
  // Trim identical prefixes and suffixes even within an identifier. Style
  // boundaries are aligned to complete graphemes by syntax.colorPieces.
  let first = 0, end = text.length, otherEnd = other.length;
  while (first < end && text[first] === other[first]) first++;
  while (end > first && otherEnd > first && text[end - 1] === other[otherEnd - 1]) { end--; otherEnd--; }
  if (first === end) return null;
  if (!total || kept / total < 0.3) {
    if (ignoreWhitespace) {
      while (first < end && /\s/u.test(text[first])) first++;
      while (end > first && /\s/u.test(text[end - 1])) end--;
    }
    return first < end && end - first < text.length * 0.7 ? [[first, end]] : null;
  }
  return out.map(([a, b]) => [Math.max(a, first), Math.min(b, end)]).filter(([a, b]) => a < b);
}

// F7 and the Stage Change button use the same runs of edited lines.
export function changesIn(rows) {
  const changes = [];
  let active = null, hunk = -1;
  rows.forEach((row, i) => {
    if (row.kind === "hunk") hunk = row.hunk;
    const add = row.kind === "+" || row.right?.kind === "+";
    const del = row.kind === "-" || row.left?.kind === "-";
    if (!add && !del) { active = null; return; }
    if (!active) {
      active = { start: i, end: i, hunk, add: 0, del: 0 };
      changes.push(active);
    }
    active.end = i;
    if (add) active.add++;
    if (del) active.del++;
  });
  return changes;
}

export function revisions(source, file, step, range) {
  const short = id => id?.slice(0, 8) || "Empty tree";
  if (source.kind === "work") {
    if (file.mark === "U") return ["New file", "Working Tree"];
    return file.group === "staged" ? ["HEAD", "Index"] : ["Index", "Working Tree"];
  }
  if (source.kind === "history") return step?.sha
    ? [short(step.parent), short(step.sha)] : ["HEAD", "Working Tree"];
  if (source.kind === "compare") return [short(source.from), short(source.to)];
  if (source.kind === "branch") return [short(range?.from), short(range?.tip)];
  if (source.kind === "stash") return ["Base", "Stash"];
  return [short(source.parent), short(source.sha)];
}

// A number made from the lines a diff adds and removes, and not from the unchanged ones
// around them: the same whether three of those are shown or the whole file.
export function changes(d) {
  let h = 5381;
  for (const hunk of d.hunks ?? []) {
    for (const l of hunk.lines) {
      if (l.kind === " ") continue;
      h = ((h << 5) + h + l.kind.charCodeAt(0)) | 0;
      for (let i = 0; i < l.text.length; i++) h = ((h << 5) + h + l.text.charCodeAt(i)) | 0;
    }
  }
  return h;
}

// A short number that changes when the text does.
export function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return h;
}

// `--numstat -z` (without renames): { path: { add, del, binary } }.
export function parseNumstat(text) {
  const out = Object.create(null);
  for (const entry of text.split("\0")) {
    const [add, del, ...parts] = entry.split("\t");
    if (!parts.length) continue;
    out[parts.join("\t")] = { add: Number(add) || 0, del: Number(del) || 0, binary: add === "-" };
  }
  return out;
}

// `--name-status -z` (without renames): [{ path, mark }], in git's order.
export function parseNameStatus(text) {
  const f = text.split("\0"), out = [];
  for (let i = 0; i + 1 < f.length; i += 2) if (f[i]) out.push({ mark: f[i][0] === "T" ? "M" : f[i][0], path: f[i + 1] });
  return out;
}
