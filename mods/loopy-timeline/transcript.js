import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { settings } from "herdr";
import { BACK_TO_BOTTOM, promptAt, transcriptLines } from "./turns.js";

// Only the visible terminal lines are painted. This view never owns the PTY.
export class Transcript {
  constructor(cx) {
    this.focus = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
  }

  open(session, cx) {
    this.close();
    this.session = session;
    this.index = session.index;
    cx.timer.after(0, () => { if (this.session === session) this.focus.focus(); });
    // Track wheel and scrollbar movement, without re-reading the database.
    this.tracker = cx.timer.every(100, cx => {
      if (this.pending || !this.count || !this.scroll.viewport_size().height) return;
      const at = promptAt(this.plan.starts, this.top());
      if (at !== this.index) { this.index = at; cx.notify(); }
    });
  }

  close() {
    this.pending?.cancel();
    this.pending = null;
    this.tracker?.cancel();
    this.count = this.columns = 0;
    this.layout = null;
    this.plan = this.session = null;
  }

  // Never wrap a conversation inside render. A resize or a new session
  // invalidates the previous job, even when it returns to the same width.
  reflow(columns, cx) {
    if (this.columns === columns) return;
    const { items } = this.session;
    const job = this.layout = {};
    this.columns = columns;
    this.count = 0;
    this.plan = null;
    this.pending?.cancel();
    this.pending = null;
    cx.spawn(async cx => {
      const pause = async () => {
        await cx.sleep(0);
        return this.layout === job;
      };
      if (!await pause()) return;
      const plan = await transcriptLines(items, columns, pause).catch(() => null);
      if (this.layout !== job) return;
      this.layout = null;
      this.plan = plan;
      cx.notify();
    });
  }

  // On Windows the native list rounds row heights to device pixels. Use
  // the actual extent: a fraction of a pixel per line adds up over long chats.
  step() {
    return this.scroll.content_size().height / this.count || this.lineHeight;
  }

  top() {
    return Math.max(0, Math.ceil(this.scroll.offset().y / this.step() - 0.01));
  }

  reveal(row) {
    // "top" only reveals the nearest edge when scrolling down in Herdr
    // 0.1.21. Center a point half a viewport below the requested line.
    const half = (this.scroll.viewport_size().height / this.step() - 1) / 2;
    const center = Math.max(0, Math.min(this.count - 1, row + Math.floor(half)));
    this.scroll.scroll_to_item(center, "center");
  }

  seek(index, cx) {
    if (index < 0 || index >= this.session.items.length) return;
    this.index = index;
    if (this.count) this.reveal(this.plan.starts[index]);
    cx.timer.after(0, () => { if (this.session) this.focus.focus(); });
    cx.notify();
  }

  key(key, cx, latest) {
    if (key === "escape" || key === "end") return latest(cx);
    if (!this.count) return;
    const page = Math.max(1, Math.floor(this.scroll.viewport_size().height / this.step()) - 1);
    const delta = { home: -this.top(), up: -1, down: 1, pageup: -page, pagedown: page }[key];
    if (typeof delta !== "number") return;
    this.reveal(Math.max(0, Math.min(this.plan.rows.length - 1, this.top() + delta)));
    cx.notify();
  }

  lines(t, cell, height, zoom, cx) {
    if (!this.width) return div();
    this.reflow(Math.max(8, Math.floor((this.width / zoom - 44) / cell) - 3), cx);
    if (!this.plan) return h_flex().size_full().justify_center().items_center().text_color(t.muted)
      .child(this.layout ? svg("mods/workspace-chrome/spinner.svg").size(16).spin(900) : "History unavailable");
    const { rows, starts } = this.plan;
    // Leave enough space to position even the last question near the top.
    const count = Math.max(rows.length, starts[starts.length - 1] + Math.ceil(this.height / zoom / height));
    if (this.lineHeight !== height || this.count !== count) {
      this.lineHeight = height;
      this.count = count;
      this.pending?.cancel();
      this.pending = cx.timer.after(16, cx => {
        this.pending = null;
        if (!this.plan) return;
        this.reveal(this.plan.starts[this.index]);
        cx.notify();
      });
    }
    const id = "codex-lines";
    const lines = v_virtual_list(id, count, height, i => String(i), range => {
      const result = [];
      for (let i = range.start; i < range.end; i++) {
        const row = rows[i];
        const el = h_flex().w_full().h(height).items_center().whitespace_nowrap().overflow_hidden();
        if (row?.prompt) el.bg(t.raised);
        if (row?.text) el.child(div().w(cell * 2).flex_none().text_color(row.prompt ? t.foreground : t.muted).child(row.marker))
          .child(div().flex_none().child(row.text));
        result.push(el);
      }
      return result;
    }).size_full().track_scroll(this.scroll);
    return div().absolute().inset_0()
      .child(div().absolute().inset_0().px(18).child(lines))
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
  }

  render(t, latestButton, latest, cx) {
    const s = settings(), size = Number(s.font_size) || 14;
    const font = s.font_family || "JetBrains Mono", zoom = s.zoom || 1;
    const cell = size * (font === "Inconsolata" ? 0.51 : 0.61);
    const height = Math.round(size * 1.3 * (s.terminal_line_height || 1));
    const blue = t.light ? "#175eaa" : "#68abf8";
    const { items, cwd } = this.session;
    return v_flex().id("codex-history").track_focus(this.focus).flex_1().min_w(0).h_full()
      .rounded(11).overflow_hidden().bg(t.background).text_color(t.foreground)
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.focus.focus(); })
      .on_key_down((e, cx) => { cx.stop_propagation(); this.key(e.key, cx, latest); })
      .child(h_flex().h(32).flex_none().px(13).gap(8).items_center().text_size(12).text_color(t.muted)
        .child(svg("mods/workspace-chrome/clock.svg").size(14))
        .child(div().font_medium().text_color(t.foreground).child("Codex"))
        .child(div().flex_1().min_w(0).truncate().child(cwd))
        .child(div().text_color(t.dim).child((this.index + 1) + " / " + items.length))
        .child(latestButton))
      .child(div().flex_1().min_h(0).relative().font_family(font).text_size(size)
        .on_size_change((size, cx) => {
          this.width = size.width;
          this.height = size.height;
          cx.notify();
        })
        .child(this.lines(t, cell, height, zoom, cx)))
      .child(h_flex().mt(6).h(height).flex_none().items_center().justify_center()
        .child(h_flex().id("codex-bottom").h_full().px(cell).items_center().cursor_pointer()
          .font_family(font).text_size(size).bg(t.input).text_color(blue).whitespace_nowrap()
          .hover(s => s.bg(blue).text_color(t.background))
          .on_click((_e, cx) => { cx.stop_propagation(); latest(cx); })
          .child(BACK_TO_BOTTOM)));
  }
}
