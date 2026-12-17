import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, HoverCard, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { appHome, checking, exec, focused, home, panes, props, readTextFile, run, settings, terminalRows, terminals, theme } from "herdr";
import { codexHistory, codexTranscript } from "./codex.js";
import { Transcript } from "./transcript.js";
import { codexBackVisible, codexItems, current, destination, inputLines, itemKey, railIndex, railSize, regularPrompts, sameRow, scan, target } from "./turns.js";

const ROW = 29;
const railY = event => event.local_position && event.bounds?.height
  ? (event.local_position.y - event.bounds.height / 2) / (settings().zoom || 1) : NaN;
const active = () => target(focused(), panes(), terminals());
const fullscreenCodex = pane => pane.agent === "codex" && !pane.scroll;
const folders = { codex: ".codex", claude: ".claude", agy: ".gemini/antigravity-cli" };

// The history layout shows the same active tab without a pane header.
// Only the snapshot passes between views, in memory, never through shared.json.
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
    if (props()?.transcript) this.reader = new Transcript(cx);
    this.list = VirtualListScrollHandle.new();
    this.height = 420;
  }

  reset(key) {
    this.pending?.cancel();
    this.pending = null;
    this.revision = null;
    this.history = null;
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

  // Codex emits status changes as a turn starts and ends. Coalesce those
  // events and rapid tab switches without polling files or idle terminals.
  schedule(pane, cx) {
    if (!cx || checking() || pane.agent !== "codex" || this.job) return;
    const revision = JSON.stringify([pane.status, pane.turn]);
    if (this.revision === revision) return;
    this.pending?.cancel();
    this.revision = revision;
    this.pending = cx.timer.after(220, cx => {
      this.pending = null;
      const here = active();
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
        const here = active();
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
          const history = await codexHistory(pane.codex, live).catch(() => null);
          if (!live() || active()?.key !== pane.key) return;
          if (history) this.history = history;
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
      if (pane.scroll && this.cache && pane.scroll.total !== this.cache.total) {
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
        this.error = "History unavailable";
        cx.notify();
        return;
      }
      this.dismissed = true;
      this.job = null;
      const retained = new Map(this.items.filter(p => p.row != null).map(p => [p.ordinal, p]));
      const session = {
        tab: focus.tab, pane: focus.pane, id: pane.id, key: pane.key, cwd, items, index, retained,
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
    if (this.reader) {
      const session = this.reader.session;
      if (!session || !samePlace(session, focused())) return;
      if (!item || (session.fullscreen && item === this.items.at(-1))) return this.latest(cx);
      const index = this.items.indexOf(item);
      if (index < 0) return;
      this.dismissed = true;
      const retained = session.retained.get(item.ordinal);
      if (retained && this.scrollTo(active(), retained)) this.latest(cx, false);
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
    if (item?.row === null && item.ordinal != null && this.history && pane.codex) {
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

  latestButton(t, pane, id) {
    return h_flex().id(id).h(24).px(6).gap(3).items_center().rounded(4).cursor_pointer()
      .text_color((pane.scroll ?? this.cache?.scroll)?.from_bottom ? t.accent : t.muted)
      .hover(s => s.bg(t.hover)).when(id === "codex-live", el => el.tooltip("Latest (Esc)"))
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
        .child(this.latestButton(t, pane, "timeline-latest")))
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
        .child(this.reader.render(t, this.latestButton(t, reading, "codex-live"), cx => this.jump(reading.key, null, cx), cx))
        .child(div().w(8).h_full().flex_none().child(this.rail(t, reading, this.reader.index)));
    }
    const pane = active();
    if (pane?.key !== this.key) this.reset(pane?.key);
    // Fullscreen Codex owns its transcript and its fold controls. Wait for
    // an identifiable thread instead of offering to relaunch in inline mode.
    if (!pane || (fullscreenCodex(pane) && !pane.codex)) return div();
    this.schedule(pane, cx);
    const t = theme(), at = fullscreenCodex(pane) ? this.items.length - 1 : current(this.items, pane.scroll ?? this.cache?.scroll);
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
