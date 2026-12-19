import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, HoverCard, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, home, layout, openOverlay, panes, props, readTextFile, run, settings, terminalRows, terminals, theme } from "herdr";
import { codexHistory, codexTranscript } from "./codex.js";
import { Transcript } from "./transcript.js";
import { codexBackVisible, codexFrame, codexItems, codexViewport, composerRows, current, destination, inputLines, itemKey, railIndex, railSize, regularPrompts, resumeHint, sameRow, scan, target, transcriptColumns, transcriptLines, transcriptMetrics } from "./turns.js";

const ROW = 29;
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
  return { at: { x: left * zoom, y: top * zoom }, width, height };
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

let client;
async function piSnapshot(pane, request, live) {
  client ??= await readTextFile(appHome() + "/mods/loopy-timeline/pi-client.cjs");
  if (!client) return { error: "Pi client missing" };
  if (!live() || active()?.key !== pane.key) return null;
  const result = await exec("node", ["-e", client, pane.id, String(pane.pid ?? 0),
    JSON.stringify(request)], { timeout: 3000 }).catch(() => null);
  if (!result) return { error: "Check Node.js in the Pi environment" };
  if (result.code || !result.stdout) return { error: "Run /reload in Pi" };
  const data = JSON.parse(result.stdout);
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
    this.list = VirtualListScrollHandle.new();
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
    this.delay?.cancel();
    this.delay = null;
    this.previewY = this.pressed = null;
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
    layers.set(layer.token, layer);
    this.cover = openOverlay({
      mod: "loopy-timeline", kind: "window", frame: "none", props: { historyLayer: layer.token }, ...bounds,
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
    if (force) { this.items = []; this.cache = null; }
    const previous = this.cache;
    cx.notify();
    cx.spawn(async cx => {
      const show = items => {
        const here = active(this.warm);
        if (!live() || here?.key !== pane.key) return;
        // The scan prepends older turns. Keep the reader's place if they have
        // started scrolling through the first page while more is arriving.
        const added = items.length - this.items.length;
        this.items = items;
        if (items.length && job.scrolled) {
          const top = Math.floor(this.list.offset().y / ROW);
          this.list.scroll_to_item(Math.max(0, top + added));
        } else if (items.length) {
          const preview = railIndex(items.length, this.height, this.previewY);
          const at = fullscreenCodex(here) ? items.length - 1 : current(items, here.scroll ?? this.cache?.scroll);
          this.list.scroll_to_item(preview < 0 ? at : preview, "center");
        }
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
    this.previewY = this.pressed = null;
    if (this.layer?.items && this.layer.view?.reader.session) {
      const i = item ? this.items.indexOf(item) : this.items.length - 1;
      if (i < 0) return;
      this.dismissed = true;
      // Let the history view handle the jump with its own current context.
      this.layer.jump = i;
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
    this.delay?.cancel();
    this.delay = null;
    this.dismissed = true;
    cx.notify();
  }

  row(t, item, i, selected) {
    const label = this.reader ? item.text.slice(0, 384).replace(/\s+/gu, " ") : item.text;
    return h_flex().w_full().h(ROW).rounded(5).px(8).gap(8).items_center().cursor_pointer()
      .bg(selected ? t.list_selection ?? t.selected : t.popover)
      .hover(s => s.bg(t.hover))
      .child(div().flex_none().w(23).text_size(11).text_color(selected ? t.accent : t.dim).child(String(i + 1)))
      .child(div().min_w(0).flex_1().truncate().text_size(12.5)
        .text_color(selected ? t.foreground : t.muted).child(label));
  }

  latestButton(t, pane) {
    return h_flex().id("timeline-latest").h(24).px(6).gap(3).items_center().rounded(4).cursor_pointer()
      .text_color((pane.scroll ?? this.cache?.scroll)?.from_bottom ? t.accent : t.muted)
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.jump(pane.key, null, cx))
      .child("Latest").child(svg("mods/workspace-chrome/chevron-down.svg").size(13));
  }

  panel(t, pane, at) {
    const rows = this.items, id = "timeline-list", key = pane.key;
    const height = Math.min(Math.max(ROW, this.height - 76), Math.max(1, Math.min(7, rows.length)) * ROW);
    return v_flex().id("timeline-panel").w(306).p(7).gap(5).bg(t.popover).rounded(8).border_1().border_color(t.border)
      .on_size_change((_size, cx) => {
        if (!this.reader && !this.cache && !this.history && !this.error) this.refresh(pane, cx);
      })
      .on_scroll_wheel(() => { if (this.job) this.job.scrolled = true; })
      .child(h_flex().h(25).px(7).gap(7).items_center().text_size(12).text_color(t.muted)
        .child(svg("mods/workspace-chrome/clock.svg").size(14))
        .child(div().font_semibold().child("Prompts"))
        .child(div().flex_1().text_size(11).text_color(t.dim).child(this.job || this.loading ? "…" : this.error || String(rows.length)))
        .child(this.latestButton(t, pane)))
      .child(div().id("timeline-choices").h(height).w_full().relative()
        .child(div().absolute().inset_0().child(rows.length
          ? v_virtual_list(id, rows.length, ROW, i => itemKey(rows[i]),
            range => rows.slice(range.start, range.end).map((item, i) => this.row(t, item, range.start + i, range.start + i === at)))
            .size_full().track_scroll(this.list).on_item_click((row, cx) => {
              const item = rows.find(x => itemKey(x) === String(row));
              if (item) this.jump(key, item, cx);
            })
          : div().px(7).py(5).text_size(12).text_color(t.dim)
            .child(this.job ? "Reading history…" : this.error || (!pane.scroll || pane.agent === "pi" ? "No prompts yet" : "No prompts in scrollback"))))
        .when(rows.length * ROW > height, e => e.child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0())));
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
        this.list.scroll_to_item(reading.index, "center");
      }
      const t = theme();
      return h_flex().size_full().bg(t.chrome)
        .child(this.reader.render(t, cx => this.jump(reading.key, null, cx), cx))
        .child(div().w(8).h_full().flex_none().child(this.rail(t, reading, this.reader.index)));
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
    return this.rail(t, pane, at);
  }

  rail(t, pane, at) {
    const { ticks, gap } = railSize(this.items.length, this.height);
    // Before the first hover, distinguish the Codex handle from the scrollbar.
    const hint = !this.items.length && pane.agent === "codex" ? Math.floor(ticks / 2) : -1;
    const mark = at < 0 ? hint : Math.round((ticks - 1) * at / Math.max(1, this.items.length - 1));
    const preview = railIndex(this.items.length, this.height, this.previewY);
    const rail = v_flex().id("timeline-rail").w(8).py(9).min_h(70).gap(gap).items_center().justify_center()
      .on_mouse_move((event, cx) => {
        const y = railY(event);
        const i = railIndex(this.items.length, this.height, y);
        if (event.pressed_button) {
          if (this.pressed !== this.items[i]) this.pressed = null;
          return;
        }
        // Preview only in the prompt list. The conversation stays put.
        const before = railIndex(this.items.length, this.height, this.previewY);
        this.previewY = y;
        if (i === before) return;
        if (i >= 0) this.list.scroll_to_item(i, "center");
        cx.notify();
      })
      .when(this.items.length > 0, el => el.cursor_pointer()
        .on_mouse_down("left", (event, cx) => {
          const i = railIndex(this.items.length, this.height, railY(event));
          this.pressed = this.items[i];
          cx.stop_propagation();
        })
        .on_click((_event, cx) => {
          const item = this.pressed;
          this.pressed = null;
          if (item && this.items.includes(item)) this.jump(pane.key, item, cx);
        }))
      .on_hover((over, cx) => {
        this.delay?.cancel();
        this.delay = null;
        if (!over) {
          this.previewY = this.pressed = null;
          cx.notify();
          return;
        }
        if (checking()) return;
        if (this.dismissed) { this.dismissed = false; cx.notify(); }
        if (this.reader) return;
        if (this.history && (fullscreenCodex(pane) || this.cache?.total === pane.scroll?.total)) return;
        this.delay = cx.timer.after(115, cx => {
          this.delay = null;
          this.refresh(pane, cx);
        });
      })
      .children(Array.from({ length: ticks }, (_, i) =>
        div().w(i === mark ? 7 : 5).h(2).rounded(1).bg(i === mark ? t.accent : t.dim).opacity(i === mark ? 1 : 0.6)));
    // The layout already reserves this 8px margin outside the terminal's scrollbar.
    return v_flex().id("timeline").size_full().items_center().justify_center()
      .on_size_change((size, cx) => { this.height = size.height / (settings().zoom || 1); cx.notify(); })
      .child(this.dismissed ? rail : HoverCard.new("timeline-" + pane.id).anchor("right_center")
        .open_delay(140).close_delay(220).trigger(rail)
        .content(this.panel(t, pane, preview < 0 ? at : preview)));
  }
}
