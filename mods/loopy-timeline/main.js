import { View, div } from "gpui-kit";
import { h_flex, v_flex, Popup } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, home, layout, openOverlay, panes, props, readTextFile, run, settings, terminalRows, terminals, theme } from "herdr";
import { codexHistory, codexRange, codexTranscript } from "./codex.js";
import { Transcript } from "./transcript.js";
import { TRANSCRIPT_LEFT_PADDING, codexBackVisible, codexFrame, codexItems, codexViewport, composerRows, current, destination, inputLines, itemKey, railIndex, railSize, railStart, regularPrompts, resumeHint, samePrompt, sameRow, scan, target, transcriptColumns, transcriptLines, transcriptMetrics } from "./turns.js";

const hoverWidths = [26, 20, 14, 10];
const excerpt = text => text.slice(0, 384)
  .replace(/^`{3}[^\n]*|^#{1,6}\s+/gm, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
  .replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, "$1$2").replace(/\s+/gu, " ").trim();
const railY = event => event.local_position && event.bounds?.height
  ? (event.local_position.y - event.bounds.height / 2) / (settings().zoom || 1) : NaN;
const active = warm => target(focused(), panes(), terminals(), warm);
const fullscreenCodex = pane => pane.agent === "codex" && !pane.scroll;
const restingCodex = pane => fullscreenCodex(pane) && (pane.status === "idle" || pane.status === "done");
const folders = { codex: ".codex", claude: ".claude", agy: ".gemini/antigravity-cli" };

// Match the active layout, including saved sidebar width, header visibility
// and zoom. Reserve the actual composer height, including multiline input.
function historyBounds(root, viewport, zoom, rows, reserve) {
  const child = (node, id) => node?.children?.find(c => c.id === id);
  const px = node => node?.hidden ? 0 : node?.size?.px ?? 0;
  const work = child(root, "work") ?? root;
  const body = child(child(work, "session-view"), "work-body");
  const frames = child(child(body, "sheet"), "pane-frames");
  const header = child(frames, frames?.active)?.content?.pane?.header;
  if (!header) return null;
  const left = work === root ? 0 : root.children.slice(0, root.children.indexOf(work))
    .reduce((sum, c) => sum + px(c), 0);
  const top = px(child(work, "tabs")) + (header.reveal === "hover" ? 0 : header.height);
  const padding = root.terminal_padding?.[0] ?? 0;
  const grid = viewport.height / zoom - top - px(child(work, "usage")) - padding * 2;
  const width = viewport.width / zoom - left - px(child(body, "sheet-right-margin"));
  const height = padding + grid * (rows - reserve) / rows;
  if (!(width > 100 && height > 60)) return null;
  // The history window consumes mouse presses. Put the existing left padding
  // outside it at the sidebar divider, keeping the full width for wrapping.
  const inset = px(child(root, "sidebar")) ? TRANSCRIPT_LEFT_PADDING : 0;
  return { at: { x: (left + inset) * zoom, y: top * zoom }, width, height, inset };
}

// A window only receives a token. Keep conversation contents in memory, never
// in its properties, saved layouts or shared.json.
const layers = globalThis[Symbol.for("loopy-timeline.views")] ??= new Map();
let serial = 0;
const transfer = Symbol.for("loopy-timeline.transcript");
const select = child => run("layout.select", { stack: "session-view", child });
function samePlace(session, focus) {
  return focus?.tab === session.tab && focus?.pane === session.pane &&
    (focus?.shown || focus?.terminal) === session.id;
}

function toBottom(pane) {
  if (pane.scroll) return run("terminal.scroll", { terminal: pane.id, to: "bottom" });
  // Only the focused local Codex with its scroll hint visible should get
  // this shortcut. Esc would also interrupt a running task at the bottom.
  if (fullscreenCodex(pane) && pane.codex &&
      codexBackVisible((from, count) => terminalRows(pane.id, from, count))) {
    run("terminal.send_key", { terminal: pane.id, keys: "ctrl-end" });
  }
}

// Only WSL needs an NVM fallback. Resolve the executable and run the client
// in the same trip, then call it directly for later requests in this distro.
const runNode = `
[ -n "$loopy_node" ] || exit 127
printf '%s\\n' "$loopy_node"
exec "$loopy_node" "$@"
`;
let client, selector, cachedNode;
async function piSnapshot(pane, request, live) {
  const distro = settings()?.wsl;
  const cached = distro && cachedNode?.distro === distro ? cachedNode.path : null;
  const discover = !!distro && !cached;
  if (!client || (discover && !selector)) {
    const folder = appHome() + "/mods/loopy-timeline/";
    [client, selector] = await Promise.all([
      client ?? readTextFile(folder + "pi-client.cjs"),
      discover ? selector ?? readTextFile(folder + "node.sh") : selector,
    ]);
    if (settings()?.wsl !== distro) return null;
  }
  if (!client) return { error: "Pi client missing" };
  if (!live() || active()?.key !== pane.key) return null;
  const args = ["-e", client, pane.id, String(pane.pid ?? 0), JSON.stringify(request)];
  const probe = discover && !!selector;
  const result = await exec(probe ? "/bin/sh" : cached || "node",
    probe ? ["-c", selector + runNode, "loopy-node", ...args] : args, { timeout: 3000 }).catch(() => null);
  if (!result || result.code === 126 || result.code === 127) {
    // A move may already have happened. Re-resolve on the next request,
    // never replay the current one after a timeout or a missing executable.
    if (cachedNode?.distro === distro) cachedNode = null;
    return { error: "Check Node.js in the Pi environment" };
  }
  if (result.code || !result.stdout) return { error: "Run /reload in Pi" };
  const split = probe ? result.stdout.indexOf("\n") : -1;
  const data = JSON.parse(result.stdout.slice(split + 1));
  if (split > 0 && result.stdout.startsWith("/") && settings()?.wsl === distro)
    cachedNode = { distro, path: result.stdout.slice(0, split) };
  if (!data.items || data.mode !== (pane.scroll ? "regular" : "fullscreen")) {
    return { error: "Pi viewport unavailable" };
  }
  return data;
}

async function prompts({ id, agent }) {
  // Remote panes can use their own scrollback without reading a local log.
  if (id.includes("/")) return new Set();
  try {
    return inputLines(await readTextFile(home() + "/" + folders[agent] + "/history.jsonl"));
  } catch { return new Set(); }
}

async function scanPane(pane, previous, local, show, live, cx) {
  const known = local ? new Set(local.map(p => p.text.split("\n", 1)[0].trim())) : await prompts(pane);
  if (!live()) return null;
  return scan({
    agent: pane.agent, known, previous, progress: local ? () => {} : show,
    read: (from, count) => terminalRows(pane.id, from, count),
    pause: async () => { await cx.sleep(0); return live(); },
  });
}

export default class Timeline extends View {
  init(_props, cx) {
    const panel = props()?.historyLayer;
    if (panel) {
      this.panel = layers.get(panel);
      if (!this.panel?.base?.rows.length) {
        const id = props().overlay;
        cx.timer.after(0, () => closeOverlay(id));
        return;
      }
      this.reader = new Transcript(cx);
      this.panel.view = this;
      this.reader.width = this.panel.width * (settings().zoom || 1);
      this.reader.open(this.panel, cx);
      return;
    }
    if (props()?.transcript) this.reader = new Transcript(cx);
    this.height = 420;
  }

  reset(key) {
    this.reveal();
    this.pending?.cancel();
    this.pending = null;
    this.revision = null;
    this.history = null;
    this.native = null;
    this.measured = null;
    this.loading = null;
    this.railFirst = this.railAt = this.browsedAt = null;
    this.clearPointer();
    this.key = key;
    this.job = null;
    this.cache = null;
    this.items = [];
    this.dismissed = false;
    this.error = "";
  }

  // Draw just the conversation. The terminal keeps its original dimensions,
  // keyboard focus, composer, status line and live agent output.
  prepare(pane, rows) {
    const focus = focused();
    if (!focus || focus.selection || this.layer || !rows) return;
    this.layer = {
      token: String(++serial), tab: focus.tab, pane: focus.pane, id: pane.id, key: pane.key, turn: pane.turn,
      embedded: true, rows, reserve: 5, cwd: pane.codex.cwd,
    };
    this.fit();
  }

  fit() {
    const layer = this.layer;
    if (!layer) return;
    const visible = panes().filter(p => p.tab === layer.tab);
    if (visible.length !== 1 && !visible.some(p => p.pane === layer.pane && p.zoomed)) return this.reveal();
    const size = globalThis.window.viewport_size();
    const zoom = settings().zoom || 1;
    const root = layout();
    const bounds = historyBounds(root, size, zoom, layer.rows, layer.reserve);
    // Read one real row only on resize. Spacer cells after wide glyphs
    // are omitted by the host. Ignore an old grid during a PTY resize.
    if (bounds && (bounds.width !== layer.width || bounds.height !== layer.height)) {
      const row = terminalRows(layer.id, 0, 1)?.rows[0];
      const columns = row?.cells.reduce((n, c) => n + (c.wide ? 2 : 1), 0);
      const height = (bounds.height - (root.terminal_padding?.[0] ?? 0)) / (layer.rows - layer.reserve);
      const metrics = transcriptMetrics(settings());
      layer.grid = Math.abs(columns * metrics.cell - bounds.width + 18) < bounds.width * 0.08 &&
        Math.abs(height - metrics.height) < metrics.height * 0.2 ? { columns, height } : null;
      layer.width = bounds.width;
      layer.height = bounds.height;
    }
    // Opening an empty overlay and notifying it from the rail can leave
    // Herdr displaying its first (empty) frame indefinitely.
    if (!layer.base) {
      if (!bounds) return this.reveal();
      return;
    }
    const signature = JSON.stringify([bounds, zoom]);
    if (signature === layer.signature) return;
    layer.signature = signature;
    layer.viewport = size;
    const reader = layer.view?.reader;
    if (reader?.session) {
      layer.anchor = reader.anchor();
      layer.index = reader.index;
      layer.follow = reader.follow;
      layer.folds = reader.folds;
    }
    if (this.cover) closeOverlay(this.cover);
    this.cover = null;
    if (!bounds) return;
    const { at, width, height, inset } = bounds;
    layer.leftPadding = TRANSCRIPT_LEFT_PADDING - inset;
    layers.set(layer.token, layer);
    this.cover = openOverlay({
      mod: "loopy-timeline", kind: "window", frame: "none", props: { historyLayer: layer.token },
      at, width: width - inset, height,
    });
  }

  reveal() {
    this.monitor?.cancel();
    this.monitor = null;
    this.layer?.wakeRail?.();
    if (this.layer) layers.delete(this.layer.token);
    this.layer = null;
    if (this.cover) closeOverlay(this.cover);
    this.cover = null;
  }

  close() {
    this.clearPointer();
    if (this.panel?.view === this) this.panel.view = null;
    this.warm = null;
    this.reveal();
    this.reader?.close();
  }

  // A bounded, one-use read can overlap an explicit local resume. Do not
  // mount anything until the foreground CLI confirms the UUID and cwd.
  preload(hint, cx) {
    if (!hint) { this.warm = null; return; }
    if (this.warm?.id === hint.id && this.warm.thread === hint.thread && this.warm.cwd === hint.cwd &&
        this.warm.turn === hint.turn && (!hint.shellPid || (this.warm.shellPid === hint.shellPid &&
        this.warm.created === hint.created && this.warm.tab === hint.tab && this.warm.pane === hint.pane))) return;
    const warm = this.warm = { ...hint, at: Date.now() };
    // A refresh may run before the zero-delay timer. Both paths must
    // await the same read, including the trip through the WSL host.
    warm.start = () => {
      if (this.warm !== warm) return;
      if (warm.result) return warm.result;
      const rows = terminalRows(hint.id, 0, 1)?.total;
      warm.result = codexHistory(hint, () => this.warm === warm, false,
        rows >= 9 && rows <= 128 ? rows : 36).catch(() => null);
      return warm.result;
    };
    cx.timer.after(0, tick => {
      const read = warm.start();
      if (!read || !hint.shellPid) return;
      tick.spawn(async task => {
        const page = await read;
        if (this.warm !== warm || page?.thread !== hint.thread || !Number.isSafeInteger(page.foregroundPid) ||
            page.foregroundPid <= 1) return;
        warm.foregroundPid = page.foregroundPid;
        // Start layout on this task instead of waiting for a second host
        // notification. The usual screen check still gates the first paint.
        const pane = active(warm);
        if (!this.key && pane?.resuming && pane.id === warm.id && pane.codex.thread === warm.thread) {
          this.reset(pane.key);
          this.schedule(pane, task);
        }
        task.notify();
      });
    });
  }

  async snapshot(pane, live, rows) {
    const warm = this.warm;
    if (warm && !pane.scroll && warm.thread === pane.codex.thread && warm.id === pane.id &&
        warm.cwd === pane.codex.cwd && warm.turn === pane.turn && Date.now() - warm.at < 5000) {
      const data = await warm.start();
      if (!live()) return null;
      // On startup the title may still change from a terminal ID to
      // the project name. Retain the read through that single transition.
      if (rows && this.warm === warm && (!pane.resuming || warm.idle)) this.warm = null;
      if (data?.items?.length && data.thread === pane.codex.thread) return data;
    }
    return codexHistory(pane.codex, live, !!pane.scroll, rows);
  }

  attach(pane, history, cx, targetIndex) {
    const layer = this.layer;
    if (!history?.items?.length || !layer) return this.reveal();
    const clicked = targetIndex != null;
    const buffer = history.cache?.length ? history.cache.concat(history.items) : history.items;
    const read = (from, count) => terminalRows(pane.id, from, count);
    // If the whole session fits in Codex's own initial history, retain its
    // real scroll, selection, links and composer. A rail click is opt-in.
    const native = !clicked && history.native && buffer.length === history.prompts.length;
    // Avoid wrapping even a single long answer when the native page is
    // already complete. An unfinished restore is checked again below.
    if (native && history.eventCount <= Math.min(100, layer.rows * 3) && codexViewport(read, history.items, true)) {
      this.native = history;
      return this.reveal();
    }
    // A launch title can change during the restore. Reuse only rows from
    // this same read. transcriptLines also rechecks text and width.
    if (this.measured?.thread !== history.thread) {
      const warm = pane.resuming && this.warm?.thread === history.thread ? this.warm : null;
      this.measured = { thread: history.thread, rows: warm ? (warm.rows ??= new Map()) : new Map() };
    }
    layer.cache = this.measured.rows;
    cx.spawn(async task => {
      const columns = transcriptColumns(layer.width, transcriptMetrics(settings()).cell, layer.grid);
      const items = clicked ? buffer : history.items;
      const base = await transcriptLines(items, columns, async () => {
        await task.sleep(0);
        return this.layer === layer;
      }, layer.cache).catch(() => null);
      if (this.layer !== layer) return;
      if (!base?.rows.length) return this.reveal();
      // The native terminal remains usable during the read and wrap. Check
      // it again just before showing anything, including scroll and drafts.
      const probe = {};
      const until = Date.now() + 1000;
      while (this.layer === layer) {
        const frame = clicked && codexBackVisible(read)
          ? { rows: read(0, 1)?.total } : codexFrame(read, history.items, probe);
        if (frame === false) break;
        if (frame?.rows) {
          const { rows } = frame;
          const here = active(this.warm), focus = focused();
          if (here?.key !== pane.key || here.turn !== pane.turn || !samePlace(layer, focus) ||
              focus.selection || (!restingCodex(here) && !(pane.resuming && here.resuming))) break;
          if (native && frame.native && history.eventCount <= Math.min(100, rows * 3)) {
            this.native = history;
            return this.reveal();
          }
          layer.rows = rows;
          layer.thread = history.thread;
          layer.items = items;
          layer.prompts = history.prompts;
          layer.first = history.prompts.length - items.length;
          layer.buffer = buffer;
          layer.tail = history.items;
          layer.columns = columns;
          layer.base = base;
          layer.index = targetIndex ?? (layer.items.length - 1);
          if (clicked) {
            layer.follow = false;
            layer.returnToNative = () => {
              if (this.layer !== layer || active()?.key !== pane.key) return;
              this.reveal();
              toBottom(pane);
            };
          }
          layer.activeIndex = layer.first + layer.index;
          layer.failed = () => { if (this.layer === layer) this.reveal(); };
          this.fit();
          if (this.layer !== layer) return;
          const syncIndex = tick => {
            if (this.layer !== layer) return;
            const index = layer.view?.reader.index;
            if (index == null) return;
            layer.index = index;
            if (layer.activeIndex === layer.first + index) return;
            layer.activeIndex = layer.first + index;
            tick.notify();
          };
          // Wait without polling. The overlay only wakes this task; notify
          // must run on the rail's own context, not on the overlay's clock.
          if (this.cover) task.spawn(async rail => {
            while (this.layer === layer) {
              await new Promise(wake => { layer.wakeRail = wake; });
              layer.wakeRail = null;
              syncIndex(rail);
            }
          });
          // Keep the more expensive composer checks at the original rate.
          // Also catch positions restored when the overlay is replaced.
          this.monitor = task.timer.every(150, tick => {
            if (this.layer !== layer) return;
            const input = composerRows((i, n) => terminalRows(layer.id, i, n), layer.rows);
            const size = globalThis.window.viewport_size();
            if (input && (input.total !== layer.rows || input.reserve !== layer.reserve ||
                size.width !== layer.viewport.width || size.height !== layer.viewport.height)) {
              layer.rows = input.total;
              layer.reserve = input.reserve;
              this.fit();
            }
            syncIndex(tick);
          });
          return;
        }
        if (Date.now() >= until) break;
        await task.sleep(probe.marker >= 0 ? 16 : 32);
      }
      if (this.layer === layer) this.reveal();
    });
  }

  // Codex emits status changes as a turn starts and ends. Coalesce those
  // events and rapid tab switches. Never keep a snapshot over a running turn.
  schedule(pane, cx) {
    if (!cx || checking() || pane.agent !== "codex") return;
    // Some restores report done and then idle for the same turn. Keep the
    // mounted list and its scroll position through that transition.
    const resting = restingCodex(pane);
    const revision = JSON.stringify([resting ? "idle" : pane.status, pane.turn]);
    // An explicit resume can already have a verified first page. Keep its
    // scroll anchor and pending layout when the idle report catches up.
    if (resting && (this.layer || this.native) && this.revision === JSON.stringify([null, pane.turn])) {
      this.revision = revision;
      if (this.warm && this.job) this.warm.idle = true;
      else if (!this.pending) this.warm = null;
    }
    if (this.revision === revision) {
      if (this.layer) this.fit();
      return;
    }
    if (this.job) this.job = null;
    this.pending?.cancel();
    const initial = fullscreenCodex(pane) && this.revision == null;
    this.revision = revision;
    this.native = null;
    if (pane.status === "working" || pane.status === "blocked") this.warm = null;
    this.reveal();
    if ((resting || pane.resuming) && pane.codex) {
      const read = (from, count) => terminalRows(pane.id, from, count);
      // A resume is already reading the snapshot. Only its grid height is
      // needed for wrapping. attach() checks the live screen after layout.
      const rows = pane.resuming && this.warm ? null : codexViewport(read);
      this.prepare(pane, rows === null ? read(0, 1)?.total : rows);
    }
    if (pane.resuming && this.warm?.foregroundPid && this.layer) {
      this.pending = null;
      return this.refresh(pane, cx, false, { sync: true });
    }
    this.pending = cx.timer.after(initial || this.layer ? 0 : 220, cx => {
      this.pending = null;
      const here = active(this.warm);
      if (here?.key === pane.key && this.key === pane.key) this.refresh(here, cx, false, { sync: true });
    });
  }

  refresh(pane, cx, force = false, request = {}) {
    if (this.reader || checking() || (fullscreenCodex(pane) && !pane.codex) || this.key !== pane.key || (this.job && !force)) return;
    const job = this.job = {};
    const live = () => job === this.job && this.key === pane.key;
    this.error = "";
    this.delay?.cancel();
    this.delay = null;
    if (force) { this.items = []; this.cache = this.browsedAt = this.railFirst = null; }
    const previous = this.cache;
    cx.notify();
    cx.spawn(async cx => {
      const show = items => {
        const here = active(this.warm);
        if (!live() || here?.key !== pane.key) return;
        // A background scan can prepend older turns. Keep the same question
        // under the pointer, including when several turns have identical text.
        const selected = this.items[this.previewIndex()];
        if (selected && items !== this.items) {
          const key = itemKey(selected);
          const index = items.findIndex(item => item.text === selected.text && itemKey(item) === key);
          const slot = railIndex(items.length, this.height, this.previewY);
          if (index < 0 || slot < 0) this.browsedAt = this.railFirst = null;
          else this.railFirst = railStart(items.length, railSize(items.length, this.height).ticks, -1, index - slot);
        }
        this.items = items;
        cx.notify();
      };
      try {
        if (pane.agent === "pi") {
          const data = await piSnapshot(pane, request, live);
          const here = active();
          if (!data || !live() || here?.key !== pane.key) return;
          this.cache = data;
          this.error = data.error || "";
          if (data.moved) this.dismissed = true;
          show(data.error ? [] : here.scroll
            ? regularPrompts(data, here.scroll, (i, n) => terminalRows(pane.id, i, n))
            : data.items);
          return;
        }
        if (pane.codex && (!this.history || request.sync || force)) {
          const startup = request.sync && !!this.layer;
          const history = await this.snapshot(pane, live, startup && this.layer.rows).catch(() => null);
          if (!live() || active(this.warm)?.key !== pane.key) return;
          if (history) this.history = { thread: history.thread, prompts: history.prompts };
          if (startup) this.attach(pane, history, cx);
        }
        const local = this.history?.prompts;
        if (fullscreenCodex(pane)) {
          show(codexItems(local, []));
          return;
        }
        const result = await scanPane(pane, previous, local, show, live, cx);
        if (!live()) return;
        if (!result && !local) throw Error("scrollback unavailable");
        this.cache = result;
        show(codexItems(local, result?.items ?? []));
      } catch {
        if (!live()) return;
        this.reveal();
        this.cache = null;
        this.items = [];
        this.browsedAt = this.railFirst = null;
        this.error = "History unavailable";
      } finally {
        if (live()) { this.job = null; cx.notify(); }
      }
    });
  }

  readFrom(pane, item, cx) {
    const { thread } = this.history, { cwd } = pane.codex;
    const focus = focused();
    const job = this.loading = {};
    const live = () => this.loading === job && this.key === pane.key && this.history?.thread === thread;
    this.error = "";
    this.delay?.cancel();
    this.delay = null;
    cx.notify();
    cx.spawn(async cx => {
      // Codex can finish replaying after the initial prompt scan. Prefer
      // newly available terminal lines even on a click before the hover delay.
      if (!item.foldable && pane.scroll && this.cache && pane.scroll.total !== this.cache.total) {
        const local = this.history.prompts;
        const result = await scanPane(pane, this.cache, local, null, live, cx).catch(() => null);
        const here = active();
        if (!live() || here?.key !== pane.key) return;
        if (result) {
          this.cache = result;
          this.items = codexItems(local, result.items);
          const hit = this.items.find(p => p.ordinal === item.ordinal);
          if (hit?.row != null && this.scrollTo(here, hit)) {
            this.loading = this.job = null;
            this.dismissed = true;
            cx.notify();
            return;
          }
        }
      }
      const items = await codexTranscript(thread, cwd).catch(() => null);
      if (!live() || active()?.key !== pane.key) return;
      this.loading = null;
      const index = items?.findIndex(p => p.ordinal === item.ordinal);
      if (index == null || index < 0) {
        if (item.row != null && this.scrollTo(active(), item)) this.dismissed = true;
        else this.error = "History unavailable";
        cx.notify();
        return;
      }
      this.dismissed = true;
      this.job = null;
      const retained = new Map(this.items.filter(p => p.row != null).map(p => [p.ordinal, p]));
      const session = {
        tab: focus.tab, pane: focus.pane, id: pane.id, key: pane.key, thread, cwd, items, index, retained,
        fullscreen: fullscreenCodex(pane), turn: pane.turn, status: pane.status,
      };
      globalThis[transfer] = session;
      try { select("codex-history"); }
      catch {
        delete globalThis[transfer];
        this.dismissed = false;
        this.error = "Loopy layout required";
      }
      cx.notify();
    });
  }

  latest(cx, bottom = true) {
    const session = this.reader.session;
    this.reader.close();
    this.reset();
    select("work-body");
    // The short composer hides Codex's scroll hint. Give the full-screen
    // terminal time to repaint it before checking the footer.
    if (!session || !samePlace(session, focused())) return;
    cx.timer.after(session.fullscreen && bottom ? 80 : 40, () => {
      if (this.reader.session || globalThis[transfer] || !samePlace(session, focused())) return;
      const pane = active();
      if (pane?.key !== session.key) return;
      run("pane.focus", { pane: session.pane });
      if (bottom) toBottom(pane);
    });
  }

  // The attached terminal can discard or reflow lines while the user reads.
  // Match the original row again before moving its viewport.
  scrollTo(pane, item) {
    if (!pane?.scroll || !sameRow((from, count) => terminalRows(pane.id, from, count), item)) return false;
    const lines = destination(pane.scroll, item.row);
    if (lines) run("terminal.scroll", { terminal: pane.id, lines });
    return true;
  }

  jump(key, item, cx) {
    if (key !== this.key) return;
    this.clearPointer();
    this.browsedAt = null;
    if (this.layer?.items && this.layer.view?.reader.session) {
      const i = item ? this.items.indexOf(item) : this.items.length - 1;
      if (i < 0) return;
      this.dismissed = true;
      // Let the history view handle the jump with its own current context.
      this.layer.jump = i;
      this.layer.view.reader.wakeJump?.();
      cx.notify();
      return;
    }
    this.reveal();
    if (this.reader) {
      const session = this.reader.session;
      if (!session || !samePlace(session, focused())) return;
      if (!item || (session.fullscreen && item === this.items.at(-1))) return this.latest(cx);
      const index = this.items.indexOf(item);
      if (index < 0) return;
      this.dismissed = true;
      const retained = session.retained.get(item.ordinal);
      if (retained && !item.work?.expandable && this.scrollTo(active(), retained)) this.latest(cx, false);
      else this.reader.seek(index, cx);
      return;
    }
    const pane = active();
    if (!pane || pane.key !== key) return;
    this.loading = null;
    // The live Codex screen can itself be scrolled away from the bottom.
    if (fullscreenCodex(pane) && (!item || item === this.items.at(-1))) {
      this.dismissed = true;
      run("pane.focus", { pane: focused().pane });
      toBottom(pane);
      cx.notify();
      return;
    }
    // Old --no-alt-screen sessions can only print plain timestamps. Don't
    // send a foldable turn back to those inert rows on a timeline click.
    if ((item?.row === null || item?.foldable) && item.ordinal != null && this.history && pane.codex) {
      if (this.native && this.native.thread === this.history.thread && fullscreenCodex(pane) &&
          (pane.status === "idle" || pane.status === "done")) {
        const index = this.items.indexOf(item);
        const read = (i, n) => terminalRows(pane.id, i, n);
        const rows = codexBackVisible(read) ? read(0, 1)?.total : codexViewport(read, this.native.items);
        if (index >= 0 && rows) {
          this.prepare(pane, rows);
          if (this.layer) {
            this.dismissed = true;
            this.attach(pane, this.native, cx, index);
            cx.notify();
            return;
          }
        }
      }
      if (this.items.includes(item)) this.readFrom(pane, item, cx);
      return;
    }
    if (fullscreenCodex(pane)) return;
    if (pane.agent === "pi" && !pane.scroll) {
      // A changed transcript returns a fresh list instead of using a stale row.
      const version = this.cache?.version;
      if (version && !this.job && (!item || this.items.includes(item))) {
        this.refresh(pane, cx, false, { version, row: item?.row ?? null });
      }
      return;
    }
    if (!item) toBottom(pane);
    else if (!this.scrollTo(pane, item)) {
      if (item.ordinal != null && this.history && pane.codex && this.items.includes(item))
        this.readFrom(pane, item, cx);
      else this.refresh(pane, cx, true);
      return;
    }
    this.job = null;
    this.dismissed = true;
    cx.notify();
  }

  cancelPeek() {
    this.peek?.timer?.cancel();
    this.peek = null;
  }

  // Look up one turn, never search by its text. Repeated prompts are common.
  reply(pane, index, cx) {
    const item = this.items[index], history = this.history;
    if (this.peek && this.peek.item !== item) this.cancelPeek();
    if (!item) return "";
    if (item.answer != null) return excerpt(item.answer);
    const prompt = history?.prompts[index];
    if (!pane.codex || !prompt || prompt.ordinal !== item.ordinal) return "";
    // The live page moves as the reader scrolls. Its snapshot buffer is
    // always a suffix, while the native path keeps the two parts separate.
    const layer = this.layer?.prompts === history.prompts ? this.layer : null;
    const native = this.native?.prompts === history.prompts ? this.native : null;
    const offset = index - history.prompts.length;
    const turn = layer?.items[index - layer.first] ?? layer?.buffer?.[layer.buffer.length + offset] ??
      native?.items[native.items.length + offset] ?? native?.cache?.[native.cache.length + native.items.length + offset];
    if (turn && samePrompt(turn, prompt)) return excerpt(turn.answer ?? "");
    if (item.excerpt != null) return item.excerpt;

    // A fast sweep stays entirely in memory. For an uncached, stationary
    // prompt read only that ordinal, with at most one local read in flight.
    if (!cx || this.peek || this.peeking || checking()) return "";
    const job = this.peek = { item };
    const live = () => this.peek === job && this.history === history && this.items[index] === item &&
      this.previewIndex() === index &&
      this.key === pane.key && active(this.warm)?.key === pane.key;
    job.timer = cx.timer.after(220, cx => {
      job.timer = null;
      if (!live()) return;
      this.peeking = true;
      cx.spawn(async cx => {
        try {
          const turns = await codexRange(history.thread, pane.codex.cwd, item.ordinal, item.ordinal);
          if (!live()) return;
          const turn = turns?.[0];
          item.excerpt = turn && samePrompt(turn, prompt) ? excerpt(turn.answer ?? "") : "";
        } catch { /* Keep just the question if local history is unavailable. */ }
        finally {
          this.peeking = false;
          cx.notify();
        }
      });
    });
    return "";
  }

  preview(t, pane, index, answer) {
    const item = this.items[index];
    const label = item ? item.text.slice(0, 384).replace(/\s+/gu, " ").trim()
      : this.error || (this.job || this.delay ? "Reading history…"
        : !pane.scroll || pane.agent === "pi" ? "No prompts yet" : "No prompts in scrollback");
    return v_flex().id("timeline-preview").w(320).p(10).gap(5).rounded(11)
      .bg(t.raised).border_1().border_color(t.border).shadow_md()
      .child(div().id("timeline-question").w_full().truncate().font_semibold()
        .text_size(13).line_height("19px").text_color(item ? t.foreground : t.dim).child(label))
      .when(!!answer, card => card.child(div().id("timeline-answer").w_full().max_h(40).overflow_hidden()
        .whitespace_normal().text_size(13).line_height("20px").text_color(t.muted).child(answer)));
  }

  // Both sets of marks use the same coordinates relative to the rail center.
  bindMarks(element, key, offset) {
    return element
      .on_mouse_move((event, cx) => {
        const i = this.point(offset + railY(event), cx);
        if (event.pressed_button && this.pressed !== this.items[i]) this.pressed = null;
      })
      .when(this.items.length > 0, el => el.cursor_pointer()
        .on_mouse_down("left", (event, cx) => {
          this.pressed = this.items[this.point(offset + railY(event), cx)];
          cx.stop_propagation();
        })
        .on_click((_event, cx) => {
          const item = this.pressed;
          this.pressed = null;
          if (item && this.items[this.previewIndex()] === item) this.jump(key, item, cx);
        }));
  }

  // The terminal keeps every column. Only the popup paints beyond the
  // eight-pixel margin, with its center on the tick under the pointer.
  highlight(t, anchor, mark, ticks, pitch, card, key) {
    const reach = hoverWidths.length - 1;
    // Draw each complete line once. Joining a short trigger to an extension
    // can produce a one-device-pixel step under fractional display scaling.
    const marks = div().relative().w(hoverWidths[0] - 6).h(2);
    for (let d = -reach; d <= reach; d++) {
      if (anchor + d < 0 || anchor + d >= ticks) continue;
      const active = anchor + d === mark;
      marks.child(div().absolute().right(-7).top(d * pitch).w(hoverWidths[Math.abs(d)]).h(2)
        .bg(!d ? t.solid_foreground : active ? t.accent : t.dim).opacity(d && !active ? 0.42 : 1));
    }
    const offset = (anchor - (ticks - 1) / 2) * pitch;
    const zone = v_flex().id("timeline-marks").h((2 * reach + 1) * pitch).justify_center().child(marks);
    return h_flex().id("timeline-surface").items_center().gap(9)
      .on_hover((over, cx) => this.hoverPart("surface", over, cx))
      .on_scroll_wheel((event, cx) => this.browse(event, cx))
      .child(card).child(this.bindMarks(zone, key, offset));
  }

  clearPointer() {
    this.cancelPeek();
    this.delay?.cancel();
    this.delay = null;
    this.hideTimer?.cancel();
    this.hideTimer = this.hoveredPart = this.previewY = this.pressed = null;
    this.wheelRemainder = 0;
  }

  // The long marks and preview share a popup outside the narrow rail. Allow
  // a pointer crossing to reach that surface before dismissing the preview.
  hoverPart(part, over, cx) {
    if (over) {
      this.hideTimer?.cancel();
      this.hideTimer = null;
      this.hoveredPart = part;
      return;
    }
    this.pressed = null;
    if (this.hoveredPart && this.hoveredPart !== part) return;
    this.hoveredPart = null;
    if (this.previewY == null) return this.clearPointer();
    // Keep pending history and reply reads alive while crossing the gap.
    this.hideTimer?.cancel();
    this.hideTimer = cx.timer.after(80, cx => {
      this.hideTimer = null;
      this.clearPointer();
      cx.notify();
    });
  }

  previewIndex(slot = railIndex(this.items.length, this.height, this.previewY)) {
    return slot < 0 ? -1 : (this.railFirst ?? 0) + slot;
  }

  point(y, cx) {
    if (!Number.isFinite(y)) return -1;
    const slot = railIndex(this.items.length, this.height, y);
    if (this.previewY == null || slot !== railIndex(this.items.length, this.height, this.previewY)) {
      this.dismissed = false;
      cx.notify();
    }
    this.previewY = y;
    return this.previewIndex(slot);
  }

  // Scroll the visible range, never the hover slot. A wheel event can come
  // from the preview, whose local coordinates are unrelated to the rail.
  browse(event, cx) {
    const count = this.items.length;
    const { ticks, gap } = railSize(count, this.height);
    const lines = event.delta_lines?.y || (event.delta?.y ?? 0) / ((gap + 2) * (settings().zoom || 1));
    if (!lines) return;
    cx.stop_propagation();
    this.pressed = null;
    if (count <= ticks) return;
    if (this.wheelRemainder * lines < 0 || event.touch_phase === "started") this.wheelRemainder = 0;
    this.wheelRemainder += lines;
    const steps = Math.trunc(this.wheelRemainder);
    if (!steps) return;
    this.wheelRemainder -= steps;
    const first = railStart(count, ticks, this.railAt, this.railFirst - steps);
    if (first === this.railFirst) return;
    this.railFirst = first;
    this.browsedAt = this.railAt;
    this.cancelPeek();
    cx.notify();
  }

  render(cx) {
    if (props()?.historyLayer) {
      const layer = this.panel;
      if (!this.reader?.session || layers.get(layer.token) !== layer) return div();
      return this.reader.render(theme(), cx => this.reader.bottom(cx), cx);
    }
    if (this.reader) {
      const reading = globalThis[transfer] ?? this.reader.session;
      delete globalThis[transfer];
      // A saved layout can outlive the in-memory snapshot. Restore the
      // full terminal on a tab/thread change or when a new turn starts.
      const pane = active();
      if (!reading || !samePlace(reading, focused()) || reading.key !== pane?.key ||
          (reading.turn != null && pane.turn != null && pane.turn !== reading.turn) ||
          (reading.status !== "working" && pane.status === "working")) {
        if (!checking()) this.latest(cx, !!pane?.scroll);
        return div();
      }
      if (this.reader.session !== reading) {
        this.reset(reading.key);
        this.items = reading.items;
        this.reader.open(reading, cx);
      }
      const t = theme();
      return h_flex().size_full().bg(t.chrome)
        .child(this.reader.render(t, cx => this.jump(reading.key, null, cx), cx))
        .child(div().w(8).h_full().flex_none().child(this.rail(t, reading, this.reader.index, cx)));
    }
    const focus = focused(), visible = panes(), terms = terminals();
    const pane = target(focus, visible, terms, this.warm);
    if (pane?.key !== this.key) this.reset(pane?.key);
    if ((!pane || (pane.agent === "codex" && pane.status == null)) && cx && !checking())
      this.preload(resumeHint(focus, visible, terms), cx);
    if (pane && this.warm && (pane.id !== this.warm.id || pane.agent !== "codex")) this.warm = null;
    // Do not attach a local transcript to an unidentified thread.
    if (!pane || (fullscreenCodex(pane) && !pane.codex)) return div();
    this.schedule(pane, cx);
    const t = theme(), at = fullscreenCodex(pane)
      ? this.layer?.activeIndex ?? this.items.length - 1
      : current(this.items, pane.scroll ?? this.cache?.scroll);
    return this.rail(t, pane, at, cx);
  }

  rail(t, pane, at, cx) {
    const count = this.items.length;
    const { ticks, gap } = railSize(count, this.height);
    const slot = railIndex(count, this.height, this.previewY);
    // Keep a manually scrolled range across brief mouse exits. A body
    // jump or a change of the active turn outside the rail resumes tracking.
    const hold = this.previewY != null || this.browsedAt === at;
    if (!hold) this.browsedAt = null;
    this.railAt = at;
    const first = railStart(count, ticks, at, hold ? this.railFirst : null);
    this.railFirst = count ? first : null;
    const middle = Math.floor(ticks / 2);
    const mark = !count && pane.agent === "codex" ? middle : at - first;
    const preview = this.previewIndex(slot);
    const anchor = this.dismissed || this.previewY == null ? -1 : !count ? middle : slot;
    const answer = this.reply(pane, anchor < 0 ? -1 : preview, cx);
    const pitch = gap + 2, span = (ticks - 1) * pitch;
    const height = Math.max(70, span + 20);
    const track = v_flex().id("timeline-rail").relative().w(8).h(height);
    const rail = this.bindMarks(track, pane.key, 0)
      .when(count > 0, el => el.on_scroll_wheel((event, cx) => {
        // A click hides the preview even if the mouse hasn't moved since.
        if (this.previewY == null) this.point(railY(event), cx);
        this.browse(event, cx);
      }))
      .on_hover((over, cx) => {
        this.hoverPart("rail", over, cx);
        if (!over || checking()) return;
        if (this.dismissed) { this.dismissed = false; cx.notify(); }
        if (this.reader || this.delay) return;
        if (this.history && (fullscreenCodex(pane) || this.cache?.total === pane.scroll?.total)) return;
        this.delay = cx.timer.after(115, cx => {
          this.delay = null;
          this.refresh(pane, cx);
        });
      })
      .children(Array.from({ length: ticks }, (_, i) => {
        const expanded = anchor >= 0 && Math.abs(i - anchor) < hoverWidths.length;
        const active = i === mark;
        const top = (height - span - 2) / 2 + i * pitch;
        if (i === anchor) {
          // This trigger stays attached to the pointer while the turns move.
          return div().absolute().left(1).top(top).w(6).h(2)
            .child(Popup.new("timeline-" + pane.id, div().w(6).h(2)).anchor("right_center")
              .content(this.highlight(t, anchor, mark, ticks, pitch, this.preview(t, pane, preview, answer), pane.key)));
        }
        return div().id("timeline-turn-" + (first + i)).absolute().top(top).right(1).w(6).h(2)
          .bg(active ? t.accent : t.dim).opacity(expanded ? 0 : active ? 1 : 0.42)
          .when(this.browsedAt != null, line => line.transition("top", { duration: 90, easing: "ease-out" }));
      }));
    // The layout already reserves this 8px margin outside the terminal's scrollbar.
    return v_flex().id("timeline").size_full().items_center().justify_center()
      .on_size_change((size, cx) => {
        const index = this.previewIndex();
        this.height = size.height / (settings().zoom || 1);
        const slot = railIndex(this.items.length, this.height, this.previewY);
        if (index >= 0 && slot >= 0) {
          const count = this.items.length;
          this.railFirst = railStart(count, railSize(count, this.height).ticks, -1, index - slot);
        }
        cx.notify();
      })
      .child(rail);
  }
}
