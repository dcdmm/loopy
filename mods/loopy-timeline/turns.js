// Positions are physical rows in one attached terminal. Even two processes
// running the same agent in the same folder have separate scrollback.
export function target(focus, panes, terminals) {
  const pane = panes.find(p => p.pane === focus?.pane);
  const id = focus?.shown || focus?.terminal;
  if (!id || pane?.terminal !== id) return null;
  const term = terminals.find(t => t.address === id);
  const names = [pane.app, term?.report?.app, pane.program?.key, term?.program?.key,
    term?.foreground?.name, pane.program?.name];
  let agent;
  for (const name of names) {
    const key = name?.toLowerCase().replace(/\.exe$/, "");
    if (key === "pi" || key === "pi-coding-agent") agent = "pi";
    if (/^(?:openai[- ])?codex(?:[- ](?:cli|tui))?$/.test(key)) agent = "codex";
    if (/^claude(?:[- ]code)?$/.test(key)) agent = "claude";
    if (/^(?:agy|antigravity|gemini)(?:[- ]cli)?$/.test(key)) agent = "agy";
    if (agent) break;
  }
  if (!agent) return null;
  if (agent === "pi" && !/^t[0-9a-z]+$/i.test(id)) return null;
  // Pi exposes its viewport through its extension. Fullscreen Codex uses
  // the local thread history, independent of the visible terminal rows.
  if (!pane.scroll && agent !== "pi" && agent !== "codex") return null;
  const fg = term?.foreground;
  // Windows can report the parent pwsh.exe while the child Pi owns the UI.
  const pid = /^pi(?:\.exe)?$/i.test(fg?.name) ? fg.pid : undefined;
  const codex = agent === "codex" && !id.includes("/") ? codexSession(pane, term, focus) : null;
  const key = JSON.stringify([id, pane.pane, agent, term?.created_ms, fg?.pid, !!pane.scroll, codex]);
  return { key, id, agent, pid, scroll: pane.scroll, codex, status: pane.status, turn: term?.turn };
}

const normalize = s => s.trim().replace(/\s+/gu, " ");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function codexSession(pane, term, focus) {
  const cwd = pane.cwd || term?.cwd || focus.cwd;
  if (!cwd) return null;
  // The spinner changes every frame. Keep the actual thread name stable.
  const title = (pane.title || term?.title || "").trim()
    .replace(/^(?:\p{S}\ufe0f?|\[ [!.] \])\s+/u, "")
    .replace(/ \| [^|]+$/, "").trim();
  const argv = term?.foreground?.argv ?? term?.argv ?? [];
  const resume = argv.indexOf("resume");
  const thread = resume > 0 && uuid.test(argv[resume + 1]) ? argv[resume + 1] : null;
  if (!thread && (!title || /^(openai )?codex( cli)?$/i.test(title))) return null;
  return { cwd, title, thread };
}

// Never guess from a project path, recency or one common prompt like "继续".
export function codexThread(session, index) {
  if (session.thread) return session.thread;
  const names = new Map();
  for (const line of (index || "").split("\n")) {
    if (!line) continue;
    try {
      const { id, thread_name } = JSON.parse(line);
      if (uuid.test(id)) names.set(id, thread_name);
    } catch { /* Index appends can be in progress. */ }
  }
  const matches = [...names].filter(([, name]) => name === session.title);
  return matches.length === 1 ? matches[0][0] : null;
}

// The terminal can contain only a suffix of a resumed conversation. Align
// backwards, keeping repeated prompts distinct. Missing rows use the inline transcript.
export function codexItems(prompts, visible) {
  if (!prompts?.length) return visible;
  const items = prompts.map(({ ordinal, text }) => ({ ordinal, text: normalize(text), row: null }));
  let end = items.length - 1;
  for (let i = visible.length - 1; i >= 0 && end >= 0; i--) {
    const line = visible[i];
    const text = normalize(line.text);
    for (let j = end; j >= 0; j--) {
      const raw = prompts[j].text;
      if (text !== items[j].text && text !== normalize(raw.split(/\r?\n/, 1)[0]) &&
          !(raw.length >= 384 && text.startsWith(items[j].text))) continue;
      items[j] = { ...line, ...items[j], row: line.row };
      end = j - 1;
      break;
    }
  }
  return items;
}

export const itemKey = item => item.ordinal != null ? "prompt-" + item.ordinal : String(item.row);

// Fit one line per question when possible. Only compress the rail when the
// window runs out of room. The list always keeps every entry.
export function railSize(count, height) {
  const space = Math.max(4, Math.floor((height - 32) * 0.82));
  const ticks = Math.min(count || 3, Math.floor(space / 4));
  return { ticks, gap: Math.min(6, Math.floor(space / ticks) - 2) };
}

// Distance from the rail's center in logical pixels. The gaps belong to
// the nearest mark. Ignore the padding above and below the group.
export function railIndex(count, height, y) {
  if (!count || !Number.isFinite(y)) return -1;
  const { ticks, gap } = railSize(count, height);
  const tick = Math.round(y / (gap + 2) + (ticks - 1) / 2);
  if (tick < 0 || tick >= ticks) return -1;
  return Math.round(tick * (count - 1) / Math.max(1, ticks - 1));
}

// Unscoped input history only confirms lines already found in the terminal.
export function inputLines(source) {
  const lines = new Set();
  for (const row of (source || "").split("\n")) {
    if (!row) continue;
    try {
      const item = JSON.parse(row);
      const text = item.text ?? item.display;
      if (typeof text === "string") lines.add(normalize(text.split(/\r?\n/, 1)[0]));
    } catch { /* A concurrent append may leave an incomplete final record. */ }
  }
  return lines;
}

function rowText(row) {
  // Herdr already omits the spacer cell following a wide glyph.
  let s = "";
  for (const cell of row.cells) s += cell.text || " ";
  return s.trimEnd();
}

export const BACK_TO_BOTTOM = "↓ Back to bottom · esc";

// Fullscreen Codex scrolls inside the active screen. On an explicit return,
// check only the footer for its own hint directly above the composer.
export function codexBackVisible(read) {
  const total = read(0, 1)?.total;
  if (!total || total < 3) return false;
  const count = Math.min(total, 16);
  const view = read(total - count, count);
  if (view?.total !== total) return false;
  const { rows } = view;
  for (let i = rows.length - 3; i >= 0; i--) {
    if (rowText(rows[i]).trimStart() === BACK_TO_BOTTOM &&
        !rowText(rows[i + 1]).trim() && rowText(rows[i + 2]).trimStart().startsWith("›")) return true;
  }
  return false;
}

function question(line, agent, known, nearEnd) {
  const body = line.replace(/^ {0,3}[│┃▌] ?/u, "").replace(/ [│┃]$/u, "");
  const match = /^ {0,3}([›❯>]|You:|User:)\s+(.+)$/u.exec(body);
  if (!match) {
    // Accept a framed or unprefixed agy question only on an exact history hit.
    if (agent !== "agy" || !known.size) return null;
    const text = normalize(body);
    return text && (body !== line || text.length >= 4) && known.has(text) ? text : null;
  }
  const [, marker, raw] = match;
  const text = normalize(raw);
  if (!text || !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text)) return null;
  if (agent === "codex" && marker === "›" && nearEnd) return null;
  if (known.has(text)) return text;
  // A Markdown quote, a selection arrow, or the editable footer is not a turn.
  if (nearEnd || marker === ">" || /^\d+[.)]\s/.test(text)) return null;
  if (agent === "codex" && marker === "›") return text;
  if (agent === "claude" && marker === "❯") return text;
  if (agent === "agy" && ["❯", "›", "You:"].includes(marker)) return text;
  return null;
}

export function sameRow(read, item) {
  const row = read(item.row, 1)?.rows[0];
  return Boolean(row && rowText(row) === item.head && Boolean(row.wrapped) === item.wrapped);
}

// Pi's regular renderer reports positions relative to its own document. Align
// it with the bottom of Herdr's retained buffer, allowing for a shell above it.
export function regularPrompts(snapshot, scroll, read) {
  const base = scroll.offset + scroll.from_bottom - snapshot.top;
  const items = [];
  for (const prompt of snapshot.items) {
    const row = base + prompt.row;
    if (row < 0 || row >= scroll.total) continue;
    const line = read(row, 1)?.rows[0];
    if (!line) continue;
    const head = rowText(line);
    if (head.trim().startsWith(prompt.text)) {
      items.push({ row, text: prompt.text, head, wrapped: !!line.wrapped });
    }
  }
  return items;
}

// Walk backwards so the latest questions can appear first. Read at most 128
// rows per host call, including one look-behind for wraps across page boundaries.
export async function scan({ agent, read, known, previous, pause, progress }) {
  const total = read(0, 1)?.total;
  if (!total) return { total: 0, items: [] };
  let keep = [], start = 0;
  if (previous?.items.length && total >= previous.total) {
    const old = previous.items;
    if (sameRow(read, old[0]) && sameRow(read, old[old.length - 1])) {
      // Always re-read the mutable input area and any recently redrawn lines.
      start = Math.max(0, previous.total - 128);
      keep = old.filter(item => item.row < start);
    }
  }
  const found = [];
  let next = "", lastUpdate = Date.now();
  for (let end = total; end > start;) {
    const from = Math.max(start, end - 127);
    const first = Math.max(0, from - 1);
    const page = read(first, end - first);
    if (!page || page.rows.length !== end - first) return null;
    for (let i = page.rows.length - 1; i >= from - first; i--) {
      const row = first + i, cells = page.rows[i];
      const head = rowText(cells);
      next = (cells.wrapped ? head + next : head).slice(0, 512);
      if (page.rows[i - 1]?.wrapped) continue;
      const text = question(next, agent, known, row >= total - 5);
      if (text) found.push({ row, head, text, wrapped: Boolean(cells.wrapped) });
    }
    end = from;
    if (end <= start) break;
    if (!previous && found.length && Date.now() - lastUpdate >= 150) {
      progress(found.slice().reverse());
      lastUpdate = Date.now();
    }
    if (!await pause()) return null;
  }
  return { total, items: keep.concat(found.reverse()) };
}

export function current(items, scroll) {
  if (!items.length || !scroll) return -1;
  if (!scroll.from_bottom) return items.length - 1;
  let at = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].row == null) continue;
    if (items[i].row > scroll.offset + 1) return at < 0 ? i : at;
    at = i;
  }
  return at;
}

export function destination(scroll, row) {
  // One context line above the prompt, clamped to the start/end of history.
  return Math.min(scroll.from_bottom, Math.max(0, row - 1) - scroll.offset);
}

// The inline reader has a fixed-height virtual list. Each question starts on
// its own line, so even identical prompts remain distinct after a resize.
const cluster = /(?:\p{Regional_Indicator}{2}|[^\u200d][\p{Grapheme_Extend}\p{Emoji_Modifier}]*(?:\u200d[^\u200d][\p{Grapheme_Extend}\p{Emoji_Modifier}]*)*|\u200d)/uy;
const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}\ufe0f]/u;

// Common ASCII and Han runs need no Unicode property lookups. A zero also
// sends the preceding character through the cluster matcher (e.g. e + accent).
function simpleWidth(c) {
  if (c <= 0x7f) return 1;
  if ((c >= 0x3400 && c <= 0x9fff) || (c >= 0xff01 && c <= 0xff60)) return 2;
  return 0;
}

// Visit one logical line at a time. Even skipped fences count toward the
// batch limit, and a long unbroken reply yields once per display row.
function* messageLines(source, prompt, columns) {
  let code = false;
  for (let from = 0; from <= source.length;) {
    const nl = source.indexOf("\n", from);
    const end = nl < 0 ? source.length : nl;
    let text = source.slice(from, nl > from && source[nl - 1] === "\r" ? nl - 1 : end);
    from = end + 1;
    if (!prompt && /^\s*`{3}/.test(text)) { code = !code; yield null; continue; }
    if (!prompt && !code) text = text.replace(/^#{1,6} +/, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
    if (text.includes("\t")) text = text.replace(/\t/g, "    ");
    if (text.length * 2 <= columns) { yield text; continue; }

    let start = 0, width = 0;
    for (let i = 0; i < text.length;) {
      let size = simpleWidth(text.charCodeAt(i)), next = i + 1;
      if (!size || (next < text.length && !simpleWidth(text.charCodeAt(next)))) {
        cluster.lastIndex = i;
        const glyph = cluster.exec(text)[0];
        next = cluster.lastIndex;
        size = wide.test(glyph) ? 2 : 1;
      }
      if (width && width + size > columns) {
        yield text.slice(start, i);
        start = i;
        width = 0;
      }
      width += size;
      i = next;
    }
    yield text.slice(start);
  }
}

// Herdr limits the time of each script callback. Bound both the amount
// of text measured and the number of rows allocated before yielding.
export async function transcriptLines(items, columns, pause) {
  const rows = [], starts = [];
  let chars = 0, lines = 0;
  for (const item of items) {
    starts.push(rows.length);
    for (const prompt of [true, false]) {
      rows.push({ text: "", prompt, marker: "" });
      const source = prompt ? item.text : item.answer;
      if (!prompt && !source) continue;
      let marker = prompt ? "›" : "•";
      for (const text of messageLines(source, prompt, columns)) {
        if (text !== null) {
          rows.push({ text, prompt, marker });
          marker = "";
          chars += text.length;
        }
        if (++lines >= 128 || chars >= 2048) {
          if (!await pause()) return null;
          chars = lines = 0;
        }
      }
      rows.push({ text: "", prompt, marker: "" });
    }
  }
  return { starts, rows };
}

export function promptAt(starts, row) {
  let first = 0, end = starts.length;
  while (first + 1 < end) {
    const mid = (first + end) >> 1;
    if (starts[mid] <= row) first = mid;
    else end = mid;
  }
  return first;
}
