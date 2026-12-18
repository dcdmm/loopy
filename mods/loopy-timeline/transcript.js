import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { settings } from "herdr";
import { codexWork } from "./codex.js";
import { BACK_TO_BOTTOM, promptAt, transcriptColumns, transcriptLines, transcriptMetrics, visibleTranscript, workLines } from "./turns.js";

const linkColor = t => t.light ? "#175eaa" : "#68abf8";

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
    if (!session.embedded) cx.timer.after(0, () => { if (this.session === session) this.focus.focus(); });
    this.follow = session.embedded && session.follow !== false;
    if (session.folds) this.folds = session.folds;
    if (session.embedded && session.base) {
      this.columns = session.columns;
      this.base = session.base;
      this.plan = visibleTranscript(this.base, this.folds);
    }
    // Track wheel and scrollbar movement, without re-reading the database.
    let lastY;
    this.tracker = cx.timer.every(100, cx => {
      if (session.embedded && session.jump != null && this.count) {
        const index = session.jump;
        session.jump = null;
        if (index === session.items.length - 1) return this.bottom(cx);
        return this.seek(index, cx);
      }
      if (this.pending || !this.count || !this.scroll.viewport_size().height) return;
      const y = this.scroll.offset().y;
      if (y === lastY) return;
      lastY = y;
      const top = this.top(y);
      if (session.embedded) {
        const following = this.atBottom();
        if (following !== this.follow) { this.follow = following; cx.notify(); }
        if (following) { this.index = session.items.length - 1; return; }
      }
      // A jump near the end may have to show earlier questions above it.
      if (this.plan.starts[this.index] > top && this.atBottom()) return;
      const at = promptAt(this.plan.starts, top);
      if (at !== this.index) { this.index = at; cx.notify(); }
    });
  }

  close() {
    this.pending?.cancel();
    this.pending = null;
    this.tracker?.cancel();
    this.count = this.columns = 0;
    this.layout = null;
    this.base = this.plan = this.session = null;
    this.folds = new Map();
    this.selected = null;
    this.offset = 0;
  }

  // Never wrap a conversation inside render. A resize or a new session
  // invalidates the previous job, even when it returns to the same width.
  reflow(columns, cx) {
    if (this.columns === columns) return;
    const { items } = this.session;
    const job = this.layout = {};
    if (this.count && !this.pending) {
      const top = this.top();
      this.index = promptAt(this.plan.starts, top);
      this.offset = top - this.plan.starts[this.index];
    }
    this.columns = columns;
    this.count = 0;
    this.base = this.plan = null;
    this.pending?.cancel();
    this.pending = null;
    cx.spawn(async cx => {
      const pause = async () => {
        await cx.sleep(0);
        return this.layout === job;
      };
      if (!await pause()) return;
      const base = await transcriptLines(items, columns, pause).catch(() => null);
      if (this.layout !== job) return;
      this.layout = null;
      this.base = base;
      if (base) {
        if (this.session.embedded) {
          this.session.base = base;
          this.session.columns = columns;
        }
        this.update(cx);
      }
      else if (this.session?.embedded) this.session.failed();
      else cx.notify();
    });
  }

  // Fold state belongs to this snapshot. Only wrap new or resized activity,
  // never all the answers on a click. No PTY input is involved.
  update(cx) {
    if (!this.base) return;
    const { columns, session } = this;
    for (const fold of this.folds.values()) {
      if (!fold.open || !fold.data || fold.block?.columns === columns || fold.wrapping === this.base) continue;
      fold.block = null;
      const base = fold.wrapping = this.base;
      cx.spawn(async cx => {
        const live = () => this.session === session && this.base === base;
        const block = await workLines(fold.ordinal, fold.data, columns, async () => {
          await cx.sleep(0);
          return live();
        }).catch(() => null);
        if (!live()) return;
        fold.wrapping = null;
        if (!block) { fold.failed = true; fold.open = false; }
        fold.block = block;
        this.update(cx);
      });
    }
    const previous = this.plan;
    this.plan = visibleTranscript(this.base, this.folds);
    // A delayed result can land above the viewport if the reader has moved.
    if (previous && this.count && !this.pending) {
      const top = this.top(), anchor = previous.rows[top];
      if (anchor && this.plan.rows[top] !== anchor) {
        const at = this.plan.rows.indexOf(anchor);
        if (at >= 0) this.restore(cx, at);
      }
    }
    cx.notify();
  }

  toggle(key, cx) {
    const { session, plan } = this;
    if (!session || !plan) return;
    const at = plan.slots.find(i => plan.rows[i].key === key);
    if (at == null) {
      if (this.selected) { this.selected = null; cx.notify(); }
      return;
    }
    const { ordinal, detail } = plan.rows[at];
    this.index = promptAt(plan.starts, at);
    this.selected = key;
    const fold = this.folds.get(key) ?? { ordinal };
    this.folds.set(key, fold);
    fold.open = !fold.open;
    if (fold.open && !fold.data && !fold.loading) {
      fold.loading = true;
      fold.failed = false;
      cx.spawn(async cx => {
        const result = await codexWork(session.thread, session.cwd, ordinal, detail).catch(() => null);
        if (this.session !== session) return;
        fold.loading = false;
        if (detail == null ? Array.isArray(result) && result.length : typeof result === "string" && result) {
          fold.data = result;
        } else {
          fold.failed = true;
          fold.open = false;
        }
        this.update(cx);
      });
    }
    this.update(cx);
  }

  // On Windows the native list rounds row heights to device pixels. Use
  // the actual extent: a fraction of a pixel per line adds up over long chats.
  step() {
    return this.scroll.content_size().height / this.count || this.lineHeight;
  }

  top(y = this.scroll.offset().y) {
    return Math.max(0, Math.ceil(y / this.step() - 0.01));
  }

  atBottom() {
    if (this.pending || !this.count) return false;
    const height = this.scroll.viewport_size().height;
    const extent = this.scroll.content_size().height;
    return height > 0 && extent > 0 && this.scroll.offset().y + height >= extent - 1;
  }

  reveal(row) {
    // A short final turn shares the viewport with the preceding turns.
    const visible = this.scroll.viewport_size().height / this.step();
    if (row + visible >= this.count) return this.scroll.scroll_to_bottom();
    // "top" only reveals the nearest edge when scrolling down in Herdr
    // 0.1.21. Center a point half a viewport below the requested line.
    const half = (visible - 1) / 2;
    const center = Math.max(0, Math.min(this.count - 1, row + Math.floor(half)));
    this.scroll.scroll_to_item(center, "center");
  }

  restore(cx, row) {
    this.pending?.cancel();
    this.pending = cx.timer.after(16, cx => {
      this.pending = null;
      if (!this.plan) return;
      this.reveal(row);
      cx.notify();
    });
  }

  seek(index, cx) {
    if (index < 0 || index >= this.session.items.length) return;
    this.follow = false;
    this.index = index;
    this.offset = 0;
    this.selected = null;
    this.pending?.cancel();
    this.pending = null;
    if (this.count) this.reveal(this.plan.starts[index]);
    if (!this.session.embedded) cx.timer.after(0, () => { if (this.session) this.focus.focus(); });
    cx.notify();
  }

  bottom(cx) {
    this.index = this.session.items.length - 1;
    this.pending?.cancel();
    this.pending = this.selected = null;
    this.follow = true;
    this.scroll.scroll_to_bottom();
    cx.notify();
  }

  key(key, cx, latest) {
    if (key === "escape" || key === "end") return latest(cx);
    if (!this.count) return;
    if (this.selected && key === "enter") return this.toggle(this.selected, cx);
    if (this.selected && (key === "up" || key === "down")) {
      const { rows, slots } = this.plan;
      const at = slots.findIndex(i => rows[i].key === this.selected);
      const next = slots[at + (key === "up" ? -1 : 1)];
      if (next != null) {
        this.selected = rows[next].key;
        this.scroll.scroll_to_item(next);
        cx.notify();
      }
      return;
    }
    const page = Math.max(1, Math.floor(this.scroll.viewport_size().height / this.step()) - 1);
    const delta = { home: -this.top(), up: -1, down: 1, pageup: -page, pagedown: page }[key];
    if (typeof delta !== "number") return;
    if (delta > 0 && this.atBottom()) return latest(cx);
    this.selected = null;
    this.reveal(Math.max(0, Math.min(this.plan.rows.length - 1, this.top() + delta)));
    cx.notify();
  }

  lines(t, cell, height, zoom, cx) {
    if (!this.width) return div();
    this.reflow(transcriptColumns(this.width / zoom, cell), cx);
    if (!this.plan && this.session.embedded) return div();
    if (!this.plan) return h_flex().size_full().justify_center().items_center().text_color(t.muted)
      .child(this.layout ? svg("mods/workspace-chrome/spinner.svg").size(16).spin(900) : "History unavailable");
    const { rows, starts } = this.plan;
    // Growing or shrinking a fold should keep the clicked header stationary.
    // Only a fresh layout needs to scroll back to the current question.
    if (!this.count) {
      if (this.follow) this.scroll.scroll_to_bottom();
      else this.restore(cx, Math.min(starts[this.index] + this.offset, (starts[this.index + 1] ?? rows.length) - 1));
    }
    this.lineHeight = height;
    this.count = rows.length;
    const id = "codex-lines";
    const session = this.session;
    const lines = v_virtual_list(id, rows.length, height, i => rows[i].key ?? String(i), range => {
      const result = [];
      for (let i = range.start; i < range.end; i++) {
        const row = rows[i];
        const el = h_flex().w_full().h(height).items_center().whitespace_nowrap().overflow_hidden();
        if (row.prompt) el.bg(t.input);
        if (row.indent) el.pl(cell * row.indent);
        if (row.muted) el.text_color(t.dim);
        if (row.key) {
          const fold = this.folds.get(row.key);
          const marker = fold?.open ? (fold.block ? "▾" : "…") : "▸";
          if (this.selected === row.key) el.text_color(linkColor(t)).font_semibold();
          el.cursor_pointer().hover(s => s.text_color(linkColor(t)))
            .child(div().w(cell * 2).flex_none().child(marker))
            .child(div().min_w(0).truncate().child(row.text));
          if (fold?.failed) el.child(div().ml(8).text_color(t.blocked).child("Retry"));
        } else if (row.text) {
          el.child(div().w(cell * 2).flex_none().text_color(row.prompt ? t.foreground : t.muted).child(row.marker))
            .child(div().flex_none().child(row.text));
        }
        result.push(el);
      }
      return result;
    }).size_full().track_scroll(this.scroll)
      .on_item_click((key, cx) => { if (this.session === session) this.toggle(key, cx); });
    return div().absolute().inset_0()
      .child(div().absolute().inset_0().pl(6).pr(12).child(lines))
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
  }

  render(t, latest, cx) {
    const { size, font, zoom, cell, height } = transcriptMetrics(settings());
    const blue = linkColor(t);
    if (this.session?.embedded) {
      const lines = this.lines(t, cell, height, zoom, cx);
      // A resize can invalidate the prepared columns. Stay transparent
      // until replacement rows exist, even if wrapping fails or is cancelled.
      if (!this.plan?.rows.length) return div();
      return div().id("codex-folded").size_full().relative().overflow_hidden()
        .bg(t.background).text_color(t.foreground).font_family(font).text_size(size)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(lines)
        .when(!this.follow, el => el.child(h_flex().absolute().bottom(0).left(0).right(0)
          .justify_center().child(div().id("history-bottom").px(cell).h(height)
            .bg(t.input).text_color(blue).cursor_pointer().child("↓ Back to bottom")
            .on_click((_e, cx) => { cx.stop_propagation(); latest(cx); }))));
    }
    return v_flex().id("codex-history").track_focus(this.focus).flex_1().min_w(0).h_full()
      .rounded(11).overflow_hidden().bg(t.background).text_color(t.foreground)
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.focus.focus(); })
      .on_key_down((e, cx) => { cx.stop_propagation(); this.key(e.key, cx, latest); })
      // GPUI applies the wheel delta to the child list before it bubbles here.
      // Restoring a jump or collapsing a fold must never close the reader.
      .on_scroll_wheel((e, cx) => {
        if (e.delta.y < 0 && this.atBottom()) latest(cx);
      })
      .child(div().flex_1().min_h(0).relative().font_family(font).text_size(size)
        .on_size_change((size, cx) => {
          this.width = size.width;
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
