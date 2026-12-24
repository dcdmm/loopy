// Positions are physical rows in one attached terminal. Even two processes
// running the same agent in the same folder have separate scrollback.
export function target(focus, panes, terminals, warm) {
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
  // Herdr may publish the shell before it publishes the foreground CLI.
  // Accept a same-tty check only for this exact launch, until the host
  // reports a process. Never override a shell, another agent or a selection.
  let confirmed;
  if (warm?.foregroundPid && term && !focus.selection && (!agent || agent === "codex") &&
      warm.id === id && term.created_ms === warm.created && term.pid === warm.shellPid &&
      focus.tab === warm.tab && focus.pane === warm.pane) {
    const hint = resumeHint(focus, panes, terminals);
    if (hint?.shellPid && hint.thread === warm.thread && hint.cwd === warm.cwd && hint.turn === warm.turn) {
      confirmed = warm.foregroundPid;
      agent = "codex";
    }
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
  const key = JSON.stringify([id, pane.pane, agent, term?.created_ms, fg?.pid ?? confirmed, !!pane.scroll, codex]);
  // Herdr can report the foreground CLI several hundred ms before its
  // first idle event. A parent shell or a matching title is not proof.
  const explicit = /^codex(?:\.exe)?$/i.test(fg?.name) && fg.cwd === codex?.cwd &&
    Array.isArray(fg.argv) && !fg.argv.includes("--no-alt-screen");
  const resuming = !!codex?.thread && !pane.scroll && pane.status == null && term.turn === 0 &&
    (!!confirmed || explicit);
  return { key, id, agent, pid, scroll: pane.scroll, codex, status: pane.status, turn: term?.turn, resuming };
}

const normalize = s => s.trim().replace(/\s+/gu, " ");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// The shell can report an explicit resume argv before the CLI paints its
// first frame. Never infer a thread from a name, directory or shell text.
export function resumeHint(focus, panes, terminals) {
  const id = focus?.shown || focus?.terminal;
  if (!id || id.includes("/") || !focus.pane) return null;
  const pane = panes.find(p => p.pane === focus.pane && p.terminal === id);
  const term = terminals.find(t => t.address === id);
  if (!pane || !term || pane.status != null || term.turn > 0) return null;
  for (const argv of [term.foreground?.argv, term.argv]) {
    if (!Array.isArray(argv) || argv.includes("--no-alt-screen")) continue;
    const i = argv.indexOf("resume");
    if (i <= 0 || !uuid.test(argv[i + 1])) continue;
    if (!argv.slice(0, i).some(arg => /(?:^|[\\/.-])codex(?:\.(?:exe|cmd|ps1|sh|js))?$/i.test(arg))) continue;
    const cwd = pane.cwd || term.cwd || focus.cwd;
    if (!cwd) continue;
    const hint = { id, cwd, thread: argv[i + 1], turn: term.turn };
    const age = Date.now() - term.created_ms;
    if (!term.foreground && !term.report && term.turn === 0 && !pane.scroll && cwd.startsWith("/") &&
        age >= 0 && age < 5000 && Number.isSafeInteger(term.pid) && term.pid > 1) {
      Object.assign(hint, { shellPid: term.pid, created: term.created_ms, tab: focus.tab, pane: focus.pane });
    }
    return hint;
  }
  return null;
}

function codexSession(pane, term, focus) {
  // The resume picker can chdir into the selected project. A parent shell
  // (and its pane) may still report the directory where Codex was launched.
  const fg = term?.foreground;
  const cwd = (/^codex(?:\.exe)?$/i.test(fg?.name) && fg.cwd) || pane.cwd || term?.cwd || focus.cwd;
  if (!cwd) return null;
  // The spinner changes every frame. Keep the actual thread name stable.
  const title = (pane.title || term?.title || "").trim()
    .replace(/^(?:\p{S}\ufe0f?|\[ [!.] \])\s+/u, "")
    .replace(/ \| [^|]+$/, "").trim();
  const argv = fg?.argv ?? term?.argv ?? [];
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
  const items = prompts.map(({ ordinal, text, foldable }) => ({ ordinal, text: normalize(text), foldable, row: null }));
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

// The Python prompt index truncates by Unicode code point, not UTF-16 unit.
export function samePrompt(item, prompt) {
  if (item.ordinal !== prompt.ordinal) return false;
  if (item.text.length <= 384) return item.text === prompt.text;
  return Array.from(item.text.slice(0, 768)).slice(0, 384).join("") === prompt.text;
}

// One mark per turn, in a vertically centered window of up to 50 turns.
export function railSize(count, height) {
  // Leave room for the preview at both ends, even on smaller panes.
  const ticks = Math.max(2, Math.floor((height - 96) / 10));
  return { ticks: Math.min(count || 3, ticks, 50), gap: 8 };
}

export function railStart(count, ticks, at, first) {
  const centered = at < 0 ? count - ticks : at - Math.floor(ticks / 2);
  return Math.max(0, Math.min(count - ticks, first ?? centered));
}

// The physical slot under the pointer, relative to the first visible turn.
// The gaps belong to the nearest mark. Ignore padding outside the group.
export function railIndex(count, height, y) {
  if (!count || !Number.isFinite(y)) return -1;
  const { ticks, gap } = railSize(count, height);
  const tick = Math.round(y / (gap + 2) + (ticks - 1) / 2);
  return tick < 0 || tick >= ticks ? -1 : tick;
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
export const TRANSCRIPT_LEFT_PADDING = 6;

// The rail lays out the first frame before it opens the history window.
// Use the same cell width for that frame and for subsequent resizes.
export function transcriptMetrics(settings) {
  const size = Number(settings.font_size) || 14;
  const font = settings.font_family || settings.font || "JetBrains Mono";
  const loopy = font === "Loopy Mono SC" || font === "Loopy Lark Plus SC";
  const cell = size * (loopy ? 500 / 833 : font === "Inconsolata" ? 0.51 : 0.61);
  const height = Math.round(size * 1.3 * (settings.terminal_line_height || 1));
  return { size, font, cell, height, zoom: settings.zoom || 1 };
}

export function transcriptColumns(width, cell, grid) {
  if (grid) return Math.max(8, Math.min(grid.columns, Math.floor((width - 18) / cell)) - 2);
  return Math.max(8, Math.floor((width - 24) / cell) - 3);
}

// null means Codex hasn't painted the history yet. Until the restore
// marker disappears, sample just that row instead of copying every cell.
const RESUMING = "Resuming session…";
export function codexFrame(read, items, probe = {}) {
  if (probe.marker >= 0) {
    const row = read(probe.marker, 1)?.rows[0];
    if (row && rowText(row).trimStart() === RESUMING) return null;
  }
  const view = read(0, 128);
  if (!view?.total) return null;
  if (view.total < 9 || view.rows.length !== view.total) return false;
  const lines = view.rows.map(r => rowText(r).trimStart());
  probe.marker = lines.indexOf(RESUMING);
  if (probe.marker >= 0 || !lines.some(Boolean)) return null;
  // Typing removes the idle hints. Narrow panes may show just the first.
  const footer = lines.at(-1);
  if ((!footer.includes("? for shortcuts") && !footer.includes("← for agents")) ||
      !lines.at(-4).startsWith("› ") ||
      lines.some(s => s.includes(BACK_TO_BOTTOM) || s.startsWith("▾ "))) return false;
  const body = lines.slice(0, -4);
  const labels = body.filter(line => /^(?:▸ )?Worked for /.test(line)).reverse();
  const prompt = body.slice(0, 3).find(line => line.startsWith("› "));
  if (!prompt && !labels.length) return false;
  let native = false;
  if (items) {
    const latest = items.at(-1);
    if (!latest?.work || !latest.answer) return false;
    if (!labels.length && prompt !== "› " + latest.text.split("\n", 1)[0].trim()) return false;
    if (labels.some((label, i) => label.replace(/^▸ /, "") !== items.at(-1 - i)?.work?.label)) return false;
    native = labels.length
      ? labels.every((label, i) => !items.at(-1 - i)?.work?.expandable || label.startsWith("▸ "))
      : !latest.work.expandable;
  }
  return { rows: view.total, native };
}

// The history window is never shown over an editor, a draft, an expanded
// native turn, or a terminal that was already scrolled away from the bottom.
export function codexViewport(read, items, native = false) {
  const frame = codexFrame(read, items);
  return frame && (!native || frame.native) && frame.rows;
}

// Typically just one row per check. A multiline draft, command picker or
// search moves the composer up. Leave the whole native control unobstructed.
export function composerRows(read, height) {
  const line = read(Math.max(0, height - 4), 1);
  const total = line?.total;
  if (!total || total < 9) return null;
  const prompt = line.rows[0] && rowText(line.rows[0]).trimStart();
  if (height === total && prompt?.startsWith("›") && !/(?:^› \/|\s[@$])/.test(prompt)) {
    return { total, reserve: 5 };
  }
  const count = Math.min(total, 32);
  const tail = read(total - count, count);
  if (tail?.total !== total) return null;
  const lines = tail.rows.map(r => rowText(r).trimStart());
  for (let i = lines.length - 1; i > 0; i--) {
    if (!lines[i].startsWith("›")) continue;
    // Candidates can appear above the prompt or below a multiline draft.
    let top = i - 1;
    if (lines[i].startsWith("› /")) {
      while (top && /^(?:› )?\/[\w-]+/.test(lines[top - 1])) top--;
    } else if (/\s[@$]/.test(lines[i])) {
      while (top && i - top < 10 && lines[top - 1]) top--;
    }
    return { total, reserve: Math.max(5, count - top) };
  }
  return { total, reserve: total };
}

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
    if (rowText(rows[i]).trimStart() !== BACK_TO_BOTTOM) continue;
    // Codex uses either a background fill or a horizontal rule above input.
    const separator = rowText(rows[i + 1]).trim();
    if ((!separator || /^─{3,}$/u.test(separator)) && rowText(rows[i + 2]).trimStart().startsWith("›")) return true;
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

// ASCII and common Han characters are one and two cells respectively.
// A mark or joiner can change the preceding character's width too.
const special = /[^\x00-\x7f\u3000-\u3002\u3400-\u9fff\uff01-\uff60]/g;
function nextSpecial(text, from) {
  special.lastIndex = from;
  return special.test(text) ? special.lastIndex - 1 : Infinity;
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

    // A uniform line can be sliced directly, including a wide glyph
    // that has to stand alone in a one-cell column.
    let at = nextSpecial(text, 0);
    if (at === Infinity) {
      const ascii = !/[^\x00-\x7f]/.test(text);
      if (ascii || !/[\x00-\x7f]/.test(text)) {
        const step = Math.max(1, Math.floor(ascii ? columns : columns / 2));
        for (let i = 0; i < text.length; i += step) yield text.slice(i, i + step);
        continue;
      }
    }

    let start = 0, width = 0;
    for (let i = 0; i < text.length;) {
      let size = text.charCodeAt(i) < 128 ? 1 : 2, next = i + 1;
      if (next >= at) {
        cluster.lastIndex = i;
        const glyph = cluster.exec(text)[0];
        next = cluster.lastIndex;
        if (next > at) at = nextSpecial(text, next);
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
export async function transcriptLines(items, columns, pause, cache) {
  const rows = [], starts = [], slots = [];
  let chars = 0, lines = 0;
  for (const item of items) {
    const start = rows.length, slot = slots.length;
    starts.push(start);
    // Cache only folded, immutable rows. An ordinal alone can be reused
    // after a rollback, and a final answer may change during replay.
    const old = cache?.get(item.ordinal);
    if (old) {
      cache.delete(item.ordinal);
      cache.cost -= old.cost;
      if (old.columns === columns && old.text === item.text && old.answer === item.answer &&
          old.label === item.work?.label && old.expandable === item.work?.expandable) {
        cache.set(item.ordinal, old);
        cache.cost += old.cost;
        for (const row of old.rows) rows.push(row);
        if (old.slot != null) slots.push(start + old.slot);
        continue;
      }
    }
    for (const prompt of [true, false]) {
      rows.push({ text: "", prompt, marker: "" });
      if (!prompt && item.work?.expandable) {
        slots.push(rows.length);
        rows.push({ key: "work-" + item.ordinal, ordinal: item.ordinal, text: item.work.label, muted: true }, {});
      }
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
    // A turn with only a final answer has a timestamp below it, no toggle.
    if (item.work && !item.work.expandable) rows.push({ text: item.work.label, marker: "", muted: true }, {});
    if (cache) {
      const cost = item.text.length + (item.answer?.length ?? 0) + (rows.length - start) * 64;
      if (cost > 128 * 1024) continue;
      cache.set(item.ordinal, { columns, text: item.text, answer: item.answer,
        label: item.work?.label, expandable: item.work?.expandable, rows: rows.slice(start),
        slot: slots.length > slot ? slots[slot] - start : null, cost });
      cache.cost = (cache.cost || 0) + cost;
      while (cache.size > 256 || cache.cost > 1024 * 1024) {
        const id = cache.keys().next().value;
        cache.cost -= cache.get(id).cost;
        cache.delete(id);
      }
    }
  }
  return { starts, rows, slots };
}

// Build only the clicked turn or tool. Tool titles occupy a single row.
// Outputs are literal text, so keep fences, indentation and Markdown intact.
export async function workLines(ordinal, data, columns, pause) {
  const rows = [], slots = [];
  const output = typeof data === "string";
  let budget = 0;
  for (const step of output ? [{ text: data }] : data) {
    if (step.tool) {
      const row = { text: step.text, indent: 4, marker: "", muted: true };
      if (step.detail != null) {
        slots.push(rows.length);
        Object.assign(row, { key: "tool-" + ordinal + "-" + step.detail, ordinal, detail: step.detail });
        if (step.patch) row.patch = step.patch;
      }
      rows.push(row);
      budget += step.text.length + 16;
    } else {
      if (!output) rows.push({});
      let marker = output ? "" : "•";
      for (const text of messageLines(step.text, output, Math.max(4, columns - (output ? 6 : 0)))) {
        if (text !== null) {
          rows.push({ text, marker, indent: output ? 6 : 0, muted: output });
          marker = "";
        }
        budget += (text?.length || 0) + 16;
        if (budget >= 2048) {
          if (!await pause()) return null;
          budget = 0;
        }
      }
    }
    if (budget >= 2048) {
      if (!await pause()) return null;
      budget = 0;
    }
  }
  return { rows, slots, columns };
}

// A fold only inserts rows below its header. Reuse all measured text and
// move the downstream prompt offsets by exactly the inserted line counts.
export function visibleTranscript(base, folds) {
  if (!folds.size) return base;
  const chunks = [], slots = [], starts = [];
  let size = 0;
  function append(block) {
    let from = 0, prompt = 0;
    function take(end) {
      while (block.starts && block.starts[prompt] < end) starts.push(size + block.starts[prompt++] - from);
      if (end > from) chunks.push(block.rows.slice(from, end));
      size += end - from;
      from = end;
    }
    for (const index of block.slots) {
      slots.push(size + index - from);
      const fold = folds.get(block.rows[index].key);
      if (!fold?.open || !fold.block) continue;
      take(index + 1);
      append(fold.block);
    }
    take(block.rows.length);
  }
  append(base);
  return { rows: [].concat(...chunks), starts, slots };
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
