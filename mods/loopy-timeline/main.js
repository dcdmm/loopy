import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, HoverCard, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { appHome, checking, exec, focused, home, panes, props, readTextFile, run, settings, terminalRows, terminals, theme } from "herdr";
import { codexHistory, codexTranscript } from "./codex.js";
import { Transcript } from "./transcript.js";
import { codexItems, current, destination, inputLines, itemKey, railIndex, railSize, regularPrompts, sameRow, scan, target } from "./turns.js";

const ROW = 29;
const railY = event => event.local_position && event.bounds?.height
  ? (event.local_position.y - event.bounds.height / 2) / (settings().zoom || 1) : NaN;
const active = () => target(focused(), panes(), terminals());
const fullscreenCodex = pane => pane.agent === "codex" && !pane.scroll;
const folders = { codex: ".codex", claude: ".claude", agy: ".gemini/antigravity-cli" };

// The two stack children have independent module locals. Hand the snapshot
// to the reader in memory only, never via layout clicks or shared.json.
const transfer = Symbol.for("loopy-timeline.transcript");
const select = child => run("layout.select", { stack: "session-view", child });
function samePlace(session, focus) {
  return focus?.tab === session.tab && focus?.pane === session.pane &&
    (focus?.shown || focus?.terminal) === session.id;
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
    this.clearHover();
    this.fetching = null;
    this.pending?.cancel();
    this.pending = null;
    this.revision = null;
    this.history = null;
    this.loading = null;
    this.delay?.cancel();
    this.delay = null;
    this.key = key;
    this.job = null;
    this.cache = null;
    this.items = [];
    this.dismissed = false;
    this.error = "";
  }

  clearHover(area) {
    if (area && this.point?.area !== area) return;
    this.point?.timer?.cancel();
    this.point = null;
    if (this.loading?.hover) this.loading = null;
  }

  // Only real pointer motion chooses a prompt. A re-render, a new turn or
  // moving the scrollbar underneath a stationary cursor must not jump.
  hover(pane, area, pos, cx) {
    if (checking() || this.key !== pane.key) return;
    const index = area === "rail" ? railIndex(this.items.length || 3, this.height, pos) : pos;
    const item = this.items[index];
    if (index < 0 || (area !== "latest" && !item && this.items.length)) return this.clearHover();
    const id = item && itemKey(item);
    const last = this.point;
    if (last?.area === area && last.id === id) {
      last.pos = pos;
      return;
    }
    const moving = last?.area === area && last.started;
    this.clearHover();
    const point = this.point = { area, pos, id, key: pane.key, started: moving };
    // A brief dwell filters crossings of the narrow edge. Once browsing,
    // follow movement more quickly and discard intermediate targets.
    const interval = pane.agent === "pi" && !pane.scroll ? 110 : 55;
    const wait = area === "latest" ? 240 : moving ? interval : 135;
    point.timer = cx.timer.after(wait, cx => {
      if (this.point !== point) return;
      point.timer = null;
      point.ready = true;
      this.follow(cx);
    });
  }

  follow(cx) {
    const point = this.point;
    if (!point?.ready || this.job || point.key !== this.key) return;
    if (point.area === "latest") {
      point.ready = false;
      return this.jump(point.key, null, cx, true);
    }
    if (!this.items.length) return;
    // The placeholder can turn into the real rail while the mouse rests.
    const index = point.id == null ? railIndex(this.items.length, this.height, point.pos)
      : this.items.findIndex(item => itemKey(item) === point.id);
    const item = this.items[index];
    if (!item) return this.clearHover();
    point.id = itemKey(item);
    point.started = true;
    point.ready = false;
    if (point.area === "rail") this.list.scroll_to_item(index, "center");
    this.jump(point.key, item, cx, true);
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
        if (items.length && (job.scrolled || this.point?.area === "list")) {
          const top = Math.floor(this.list.offset().y / ROW);
          this.list.scroll_to_item(Math.max(0, top + added));
        } else if (items.length) this.list.scroll_to_item(fullscreenCodex(here) ? items.length - 1 :
          current(items, here.scroll ?? this.cache?.scroll), "center");
        cx.notify();
      };
      try {
        if (pane.agent === "pi") {
          const { hover, ...payload } = request;
          const data = await piSnapshot(pane, payload, live);
          const here = active();
          if (!data || !live() || here?.key !== pane.key) return;
          this.cache = data;
          this.error = data.error || "";
          if (data.moved) this.dismissed = !hover;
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
        if (live()) {
          this.job = null;
          if (this.items.length) this.follow(cx);
          else this.clearHover();
          cx.notify();
        }
      }
    });
  }

  readFrom(pane, item, cx, hover) {
    const { thread } = this.history, { cwd } = pane.codex;
    const focus = focused();
    const job = this.loading = { hover };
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
            this.dismissed = !hover;
            cx.notify();
            return;
          }
        }
      }
      // Share one in-flight lookup when the pointer crosses several old
      // prompts. Only the latest target may consume the result.
      if (this.fetching?.thread !== thread) {
        this.fetching = { thread, result: codexTranscript(thread, cwd).catch(() => null) };
      }
      const fetching = this.fetching;
      const items = await fetching.result;
      if (this.fetching === fetching) this.fetching = null;
      if (!live() || active()?.key !== pane.key) return;
      this.loading = null;
      const index = items?.findIndex(p => p.ordinal === item.ordinal);
      if (index == null || index < 0) {
        this.error = "History unavailable";
        cx.notify();
        return;
      }
      this.dismissed = !hover;
      this.clearHover();
      this.job = null;
      const retained = new Map(this.items.filter(p => p.row != null).map(p => [p.ordinal, p]));
      const session = { tab: focus.tab, pane: focus.pane, id: pane.id, key: pane.key, cwd, items, index, retained };
      globalThis[transfer] = session;
      try { select("codex-transcript"); }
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
    // Wait for the real terminal to reattach. A tab change must never
    // scroll or steal keyboard focus from the newly selected terminal.
    if (!session || !samePlace(session, focused())) return;
    cx.timer.after(40, () => {
      if (this.reader.session || globalThis[transfer] || !samePlace(session, focused())) return;
      run("pane.focus", { pane: session.pane });
      if (bottom && active()?.scroll) run("terminal.scroll", { terminal: session.id, to: "bottom" });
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

  jump(key, item, cx, hover = false) {
    if (key !== this.key) return;
    if (!hover) this.clearHover();
    if (this.reader) {
      const session = this.reader.session;
      if (!session || !samePlace(session, focused())) return;
      if (!item) return this.latest(cx);
      const index = this.items.indexOf(item);
      if (index < 0) return;
      this.dismissed = !hover;
      const retained = session.retained.get(item.ordinal);
      if (retained && this.scrollTo(active(), retained)) this.latest(cx, false);
      else this.reader.seek(index, cx);
      return;
    }
    const pane = active();
    if (!pane || pane.key !== key) return;
    this.loading = null;
    if (item?.row === null && item.ordinal != null && this.history && pane.codex) {
      if (this.items.includes(item)) this.readFrom(pane, item, cx, hover);
      return;
    }
    if (fullscreenCodex(pane)) return;
    if (pane.agent === "pi" && !pane.scroll) {
      // A changed transcript returns a fresh list instead of using a stale row.
      const version = this.cache?.version;
      if (version && !this.job && (!item || this.items.includes(item))) {
        this.refresh(pane, cx, false, { hover, version, row: item?.row ?? null });
      }
      return;
    }
    if (!item) run("terminal.scroll", { terminal: pane.id, to: "bottom" });
    else if (!this.scrollTo(pane, item)) {
      if (item.ordinal != null && this.history && pane.codex && this.items.includes(item))
        this.readFrom(pane, item, cx, hover);
      else this.refresh(pane, cx, true);
      return;
    }
    this.job = null;
    this.delay?.cancel();
    this.delay = null;
    this.dismissed = !hover;
    cx.notify();
  }

  row(t, item, i, selected) {
    return h_flex().w_full().h(ROW).rounded(5).px(8).gap(8).items_center().cursor_pointer()
      .bg(selected ? t.list_selection ?? t.selected : t.popover)
      .hover(s => s.bg(t.hover))
      .child(div().flex_none().w(23).text_size(11).text_color(selected ? t.accent : t.dim).child(String(i + 1)))
      .child(div().min_w(0).flex_1().truncate().text_size(12.5)
        .text_color(selected ? t.foreground : t.muted).child(item.text));
  }

  openCodex(key, resume) {
    const pane = active(), focus = focused();
    if (checking() || !focus || pane?.key !== key || this.key !== key) return;
    // Let the user choose the thread. --last could open a different session
    // in the same folder. Never send input or exit the current Codex.
    const argv = ["codex", "--no-daemon", "--no-alt-screen"];
    if (resume) argv.push("resume");
    run("tab.new", { space: focus.space, folder: focus.cwd, argv });
  }

  codexPanel(t, key) {
    const button = (label, resume) => h_flex().id(resume ? "timeline-resume" : "timeline-new")
      .rounded(4).h(25).px(8).cursor_pointer().items_center().text_color(t.accent)
      .hover(s => s.bg(t.hover)).child(label).on_click(() => this.openCodex(key, resume));
    return v_flex().id("timeline-codex").w(248).p(10).gap(5).bg(t.popover).rounded(8)
      .border_1().border_color(t.border).text_size(12)
      .child(div().px(6).text_color(t.muted).child("Codex · Fullscreen"))
      .child(div().px(6).text_color(t.foreground).child("Open a new tab with the timeline"))
      .child(h_flex().gap(5).child(button("Resume…", true)).child(button("New chat", false)));
  }

  latestButton(t, pane, id) {
    return h_flex().id(id).h(24).px(6).gap(3).items_center().rounded(4).cursor_pointer()
      .text_color((pane.scroll ?? this.cache?.scroll)?.from_bottom ? t.accent : t.muted)
      .hover(s => s.bg(t.hover)).when(id === "codex-live", el => el.tooltip("Latest (Esc)"))
      .on_mouse_move((event, cx) => {
        if (event.pressed_button) return this.clearHover();
        this.hover(pane, "latest", null, cx);
      })
      .on_hover(over => { if (!over) this.clearHover("latest"); })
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
      .on_scroll_wheel(() => { this.clearHover("list"); if (this.job) this.job.scrolled = true; })
      .child(h_flex().h(25).px(7).gap(7).items_center().text_size(12).text_color(t.muted)
        .child(svg("mods/workspace-chrome/clock.svg").size(14))
        .child(div().font_semibold().child("Prompts"))
        .child(div().flex_1().text_size(11).text_color(t.dim).child(this.job || this.loading ? "…" : this.error || String(rows.length)))
        .child(this.latestButton(t, pane, "timeline-latest")))
      .child(div().id("timeline-choices").h(height).w_full().relative()
        .on_hover(over => { if (!over) this.clearHover("list"); })
        .on_mouse_move((event, cx) => {
          const pos = event.local_position, zoom = settings().zoom || 1;
          if (!rows.length || !pos || event.pressed_button || pos.x > event.bounds?.width - 10 * zoom)
            return this.clearHover("list");
          // Virtual rows cannot have their own handlers. Account for both
          // wheel offset and device-pixel rounding in the measured extent.
          const step = this.list.content_size().height / rows.length || ROW;
          const index = Math.floor((this.list.offset().y + pos.y / zoom) / step);
          this.hover(pane, "list", index, cx);
        })
        .child(div().absolute().inset_0().child(rows.length
          ? v_virtual_list(id, rows.length, ROW, i => itemKey(rows[i]),
            range => rows.slice(range.start, range.end).map((item, i) => this.row(t, item, range.start + i, range.start + i === at)))
            .size_full().track_scroll(this.list).on_item_click((row, cx) => {
              const item = rows.find(x => itemKey(x) === String(row));
              if (item) this.jump(key, item, cx);
            })
          : div().px(7).py(5).text_size(12).text_color(t.dim)
            .child(this.job ? "Reading history…" : this.error || (pane.agent === "pi" ? "No prompts yet" : "No prompts in scrollback"))))
        .when(rows.length * ROW > height, e => e.child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0())));
  }

  render(cx) {
    if (this.reader) {
      const reading = globalThis[transfer] ?? this.reader.session;
      delete globalThis[transfer];
      // A saved stack selection can outlive the in-memory transcript.
      if (!reading || !samePlace(reading, focused())) {
        if (!checking()) this.latest(cx);
        return div();
      }
      if (this.reader.session !== reading) {
        this.reset(reading.key);
        this.items = reading.items.map(({ ordinal, text }) => ({ ordinal, text: text.replace(/\s+/gu, " ") }));
        this.reader.open(reading, cx);
        this.list.scroll_to_item(reading.index, "center");
      }
      const t = theme();
      return h_flex().size_full().bg(t.chrome)
        .child(this.reader.render(t, this.latestButton(t, reading, "codex-live"), cx => this.latest(cx), cx))
        .child(div().w(8).h_full().flex_none().child(this.rail(t, reading, this.reader.index)));
    }
    const pane = active();
    if (pane?.key !== this.key) this.reset(pane?.key);
    if (!pane) return div();
    this.schedule(pane, cx);
    const t = theme(), at = fullscreenCodex(pane) ? this.items.length - 1 : current(this.items, pane.scroll ?? this.cache?.scroll);
    return this.rail(t, pane, at);
  }

  rail(t, pane, at) {
    const { ticks, gap } = railSize(this.items.length, this.height);
    // Before the first hover, distinguish the Codex handle from the scrollbar.
    const hint = !this.items.length && pane.agent === "codex" ? Math.floor(ticks / 2) : -1;
    const mark = at < 0 ? hint : Math.round((ticks - 1) * at / Math.max(1, this.items.length - 1));
    const rail = v_flex().id("timeline-rail").w(8).py(9).min_h(70).gap(gap).items_center().justify_center()
      .on_mouse_move((event, cx) => {
        if (event.pressed_button) return this.clearHover();
        this.hover(pane, "rail", railY(event), cx);
      })
      .when(this.items.length > 0, el => el.cursor_pointer().on_mouse_down("left", (event, cx) => {
        const i = railIndex(this.items.length, this.height, railY(event));
        if (i < 0) return;
        cx.stop_propagation();
        this.jump(pane.key, this.items[i], cx);
      }))
      .on_hover((over, cx) => {
        this.delay?.cancel();
        this.delay = null;
        if (!over) return this.clearHover("rail");
        if (checking()) return;
        if (this.dismissed) { this.dismissed = false; cx.notify(); }
        if (this.reader) { this.list.scroll_to_item(at, "center"); return; }
        if (fullscreenCodex(pane) || (this.history && this.cache?.total === pane.scroll?.total)) return;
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
        .content(fullscreenCodex(pane) && !this.history ? this.codexPanel(t, pane.key) : this.panel(t, pane, at)));
  }
}
