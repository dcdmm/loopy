import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { settings } from "herdr";
import { codexRange, codexWork } from "./codex.js";
import { ReadChannel } from "./read-channel.js";
import { BACK_TO_BOTTOM, TRANSCRIPT_LEFT_PADDING, promptAt, samePrompt, transcriptColumns, transcriptLines, transcriptMetrics, visibleTranscript, workLines } from "./turns.js";

const linkColor = t => t.light ? "#175eaa" : "#68abf8";
const pageSize = s => Math.max(24, s.tail.length * 2);
const bufferStart = s => s.prompts.length - (s.buffer?.length ?? 0);
const FRAME_MS = 16, IDLE_MS = 120, STILL_FRAMES = 12;

// The live window already owns these immutable rows even when they no longer
// fit in the text cache. Slice at turn boundaries before shifting row offsets.
function joinPage(previous, page, keep, prepend) {
  let retained = previous;
  if (keep < previous.starts.length) {
    const first = prepend ? 0 : previous.starts.length - keep;
    const from = previous.starts[first], to = previous.starts[first + keep] ?? previous.rows.length;
    retained = {
      rows: previous.rows.slice(from, to),
      starts: previous.starts.slice(first, first + keep).map(i => i - from),
      slots: previous.slots.filter(i => i >= from && i < to).map(i => i - from),
    };
  }
  const left = prepend ? page : retained, right = prepend ? retained : page;
  const shift = i => i + left.rows.length;
  return {
    rows: left.rows.concat(right.rows),
    starts: left.starts.concat(right.starts.map(shift)),
    slots: left.slots.concat(right.slots.map(shift)),
  };
}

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
    // A resized overlay is a new task owner. Never adopt a pending read
    // or wrap that the discarded view can no longer complete.
    if (session.folds) {
      this.folds = new Map([...session.folds].filter(([, f]) => !f.loading && !f.wrapping));
    }
    if (session.embedded && session.base) {
      this.columns = session.columns;
      this.base = session.base;
      this.plan = visibleTranscript(this.base, this.folds);
      this.resume = session.anchor;
    }
    // The window owns its scroll handle. A task started by the rail can
    // redraw only the rail, even if a shared promise wakes this view.
    let lastY, lastSignal = -Infinity;
    const track = cx => {
      if (this.layout) return;
      if (session.embedded && session.jump != null && this.count) {
        const index = session.jump;
        session.jump = null;
        if (index === session.prompts.length - 1) return this.bottom(cx);
        if (index >= session.first && index < session.first + session.items.length)
          return this.seek(index - session.first, cx);
        return this.load(cx, 0, index);
      }
      if (this.pending || !this.count) return;
      const y = this.scroll.offset().y;
      if (y === lastY && !this.wheelPending && this.pageCenter == null) return;
      // A stationary transcript only needs the offset. Share one set of
      // host measurements between paging, bottom detection and the rail.
      const height = this.scroll.viewport_size().height;
      if (!height) return;
      const extent = this.scroll.content_size().height;
      if (!extent) return;
      lastY = y;
      const bottom = !this.more() && y + height >= extent - 1;
      if (session.embedded) {
        this.prefetch(cx, y, height, extent);
        this.wheelPending = false;
        if (bottom !== this.follow) { this.follow = bottom; cx.notify(); }
        if (bottom) { this.index = session.items.length - 1; return; }
      }
      const top = this.top(y, extent / this.count);
      // A jump near the end may have to show earlier questions above it.
      if (this.plan.starts[this.index] > top && bottom) return;
      const at = promptAt(this.plan.starts, top);
      if (at !== this.index) {
        this.index = at;
        // The embedded rail observes the index from its own window.
        if (!session.embedded) cx.notify();
      }
    };
    this.track = cx => {
      // A replaced overlay must not consume the new reader's pending jump.
      if (this.session !== session || (session.view && session.view.reader !== this)) return;
      const before = lastY, moving = this.wheelPending || session.jump != null || this.pageCenter != null;
      track(cx);
      if (this.session !== session) return;
      if (session.embedded) {
        if (moving || before !== lastY) this.motion(cx);
        else if (this.interval === FRAME_MS && ++this.still >= STILL_FRAMES) this.trackEvery(cx, IDLE_MS);
      }
      // Coalesce fast moves on this existing clock, without polling at rest.
      if (!session.wakeRail || session.activeIndex === session.first + this.index) return;
      const now = Date.now();
      if (now >= lastSignal && now - lastSignal < 32) return;
      lastSignal = now;
      session.wakeRail();
    };
    this.still = 0;
    this.trackEvery(cx, session.embedded ? FRAME_MS : 100);
  }

  motion(cx) {
    this.still = 0;
    if (this.interval === IDLE_MS) this.trackEvery(cx, FRAME_MS);
  }

  trackEvery(cx, ms) {
    this.tracker?.cancel();
    this.wakeJump?.();
    this.wakeJump = null;
    this.interval = ms;
    const timer = this.tracker = cx.timer.every(ms, this.track);
    // A native scrollbar can move with no wheel event. Check it occasionally
    // at rest, but let a rail click wake the owning overlay immediately.
    if (ms === IDLE_MS && this.session.view?.reader === this) cx.spawn(async owner => {
      if (this.tracker !== timer) return;
      if (this.session.jump == null) await new Promise(wake => { this.wakeJump = wake; });
      if (this.tracker === timer && this.session?.view?.reader === this && this.session.jump != null)
        this.track(owner);
    });
  }

  close() {
    this.workReader?.close();
    this.workReader = null;
    this.wheelPending = false;
    this.pageCenter = null;
    this.page = this.resume = this.center = null;
    this.pending?.cancel();
    this.pending = null;
    this.tracker?.cancel();
    this.tracker = this.track = this.interval = null;
    this.wakeJump?.();
    this.wakeJump = null;
    this.count = this.columns = 0;
    this.layout = null;
    this.base = this.plan = this.session = null;
    this.folds = new Map();
    this.selected = null;
    this.offset = 0;
  }

  // Preserve the line inside the actual answer, including when the pane
  // changes width. The line number alone is only meaningful at one width.
  anchor() {
    if (!this.count || this.pending) return this.resume;
    const top = Math.min(this.count - 1, this.top());
    const i = promptAt(this.plan.starts, top);
    const start = this.plan.starts[i];
    let chars = 0;
    for (let j = start; j < top; j++) chars += this.plan.rows[j].text?.length || 0;
    return { ordinal: this.session.items[i].ordinal, columns: this.session.columns ?? this.columns,
      offset: top - start, chars };
  }

  resumeRow() {
    const { starts, rows } = this.plan;
    const anchor = this.resume;
    this.resume = null;
    if (anchor) {
      const i = this.session.items.findIndex(item => item.ordinal === anchor.ordinal);
      if (i >= 0) this.index = i;
    }
    const start = starts[this.index], end = starts[this.index + 1] ?? rows.length;
    if (anchor && anchor.columns !== this.columns && anchor.chars) {
      let chars = 0;
      for (let i = start; i < end; i++) {
        chars += rows[i].text?.length || 0;
        if (chars > anchor.chars) return i;
      }
    }
    return Math.min(start + (anchor?.offset ?? this.offset), end - 1);
  }

  more() {
    const s = this.session;
    return s?.embedded && s.first + s.items.length < s.prompts.length;
  }

  prefetch(cx, y, h, extent) {
    // A prepend can move the scrollbar into the opposite preload zone on
    // tall panes. Ignore just the expected recenter, never a wheel or drag.
    if (this.pageCenter != null) {
      const step = extent / this.count;
      const target = Math.max(0, Math.min(extent - h, (this.pageCenter + 0.5) * step - h / 2));
      this.pageCenter = null;
      if (!this.wheelPending && Math.abs(y - target) <= step / 2 + 1) return;
    }
    const s = this.session, last = s.first + s.items.length;
    const more = last < s.prompts.length;
    const below = extent - h - y;
    const up = s.first > 0 && (!more || y <= below);
    // Even one missing turn needs a process round trip. Decide using the
    // start of the requested page, not the start of the visible window.
    const from = up ? Math.max(0, s.first - pageSize(s)) : last;
    const cold = from < bufferStart(s);
    // A short initial tail may already be within five screens. Keep startup
    // local until scrolling begins, unless there is no scroll range at all.
    if (cold && !more && below <= 1 && y > 0 && this.follow && !this.wheelPending) return;
    const lead = h * (cold ? 5 : 2);
    const direction = up && y <= lead ? -1 : more && below <= lead ? 1 : 0;
    if (this.page) {
      // Keep a single read in flight. A rail jump always takes precedence.
      this.page.reversed = direction !== 0 && this.page.direction === -direction;
    } else if (direction) this.load(cx, direction);
  }

  // Pages use the same global prompt index as the rail. Only the adjacent
  // range (or the neighbourhood of a distant click) crosses the process
  // boundary. No placeholders enter the list during I/O.
  load(cx, direction, target) {
    const s = this.session, { prompts, first, items, tail } = s;
    const last = first + items.length;
    const batch = pageSize(s);
    const latest = target === prompts.length - 1;
    const from = latest ? prompts.length - tail.length : direction < 0 ? Math.max(0, first - batch)
      : direction > 0 ? last : Math.max(0, target - Math.floor(batch / 2));
    const end = direction < 0 ? first : Math.min(prompts.length, from + batch);
    if (from >= end) return;
    const job = this.page = { direction };
    const live = () => this.session === s && this.page === job && !job.reversed &&
      (!s.view || s.view.reader === this) && s.items === items && s.jump == null;
    cx.spawn(async task => {
      try {
        const offset = bufferStart(s);
        let chunk;
        if (latest) chunk = tail;
        else if (from >= offset) chunk = s.buffer.slice(from - offset, end - offset);
        else {
          const until = Math.min(end, offset);
          chunk = await codexRange(s.thread, s.cwd, prompts[from].ordinal, prompts[until - 1].ordinal);
          if (!live() || chunk?.length !== until - from) return;
          if (end > offset) chunk = chunk.concat(s.buffer.slice(0, end - offset));
        }
        if (!live() || chunk?.length !== end - from ||
            chunk.some((item, i) => !samePrompt(item, prompts[from + i]))) return;
        let next = direction < 0 ? chunk.concat(items) : direction > 0 ? items.concat(chunk) : chunk;
        const limit = batch * 4;
        const start = direction > 0 ? first + Math.max(0, next.length - limit) : from;
        if (next.length > limit) next = direction > 0 ? next.slice(-limit) : next.slice(0, limit);
        const previous = direction && this.columns === s.columns && this.base?.starts.length === items.length
          ? this.base : null;
        const page = await transcriptLines(previous ? chunk : next, this.columns, async () => {
          await task.sleep(0);
          return live();
        }, s.cache);
        if (!live() || !page?.rows.length) return;
        const base = previous ? joinPage(previous, page, next.length - chunk.length, direction < 0) : page;

        // Take the anchor *after* reading and wrapping: a wheel gesture may
        // have moved during either step. Update the scroll and list together.
        const plan = visibleTranscript(base, this.folds);
        const follow = latest || (direction < 0 && this.follow && this.atBottom());
        if (follow && start + next.length < prompts.length) return;
        // Appending below the viewport keeps the exact fractional pixel offset.
        // Centering on a row here would interrupt a continuous wheel gesture.
        const appendOnly = direction > 0 && start === first;
        let index = direction ? this.index : target - start;
        if (direction && !follow && !appendOnly) {
          // An expansion above the viewport may already have shifted the
          // target line, with its scroll correction still waiting for layout.
          const step = this.step(), half = this.scroll.viewport_size().height / 2;
          const mid = this.pending ? this.pending.row + Math.floor(half / step - 0.5)
            : Math.floor((this.scroll.offset().y + half) / step);
          const at = promptAt(this.plan.starts, mid);
          const moved = at + first - start;
          if (moved < 0 || moved >= next.length) return;
          this.center = plan.starts[moved] + mid - this.plan.starts[at];
          index = Math.max(0, Math.min(next.length - 1, this.index + first - start));
        }
        s.first = start;
        s.items = next;
        for (const [key, fold] of this.folds) {
          if (fold.ordinal < next[0].ordinal || fold.ordinal > next.at(-1).ordinal) this.folds.delete(key);
        }
        this.follow = follow;
        this.index = follow ? next.length - 1 : index;
        this.base = s.base = base;
        this.plan = plan;
        if (!appendOnly) {
          this.pending?.cancel();
          this.pending = null;
          this.count = 0;
        }
        this.offset = 0;
        this.resume = null;
        if (!direction) this.selected = null;
        task.notify();
      } catch { /* Leave the last readable page in place. A wheel or click retries. */ }
      finally {
        if (this.page === job) {
          this.page = null;
          // Recheck the latest edge once, even if the thumb has stopped.
          if (job.reversed && s.jump == null) this.wheelPending = true;
        }
      }
    });
  }

  // Never wrap a conversation inside render. A resize or a new session
  // invalidates the previous job, even when it returns to the same width.
  reflow(columns, cx) {
    if (this.columns === columns) return;
    const { items } = this.session;
    const job = this.layout = {};
    this.page = this.pageCenter = null;
    if (this.count && !this.pending) {
      if (this.session.embedded && !this.follow) this.resume = this.anchor();
      const top = this.top();
      this.index = promptAt(this.plan.starts, top);
      this.offset = top - this.plan.starts[this.index];
    }
    this.columns = columns;
    if (!this.session.embedded) {
      this.count = 0;
      this.base = this.plan = null;
    }
    this.pending?.cancel();
    this.pending = null;
    // A moving divider replaces the embedded view at each new width.
    // Keep painting its existing rows until the width settles for two frames.
    const settle = this.session.embedded && this.plan ? 36 : 0;
    cx.spawn(async cx => {
      const pause = async (ms = 0) => {
        await cx.sleep(ms);
        return this.layout === job;
      };
      if (!await pause(settle)) return;
      const base = await transcriptLines(items, columns, pause, this.session.cache).catch(() => null);
      if (this.layout !== job) return;
      this.layout = null;
      this.base = base;
      if (base) {
        if (this.session.embedded) {
          if (this.count && !this.follow && this.scroll.viewport_size().height) this.resume = this.anchor();
          this.count = 0;
          this.session.base = base;
          this.session.columns = columns;
        }
        this.update(cx);
      } else if (this.session?.embedded) this.session.failed();
      else cx.notify();
    });
  }

  // Fold state belongs to this snapshot. Only wrap new or resized activity,
  // never all the answers on a click. No PTY input is involved.
  update(cx) {
    if (!this.base) return;
    this.motion(cx);
    const { columns, session } = this;
    for (const [key, fold] of this.folds) {
      if (!fold.open || !fold.data || fold.block?.columns === columns || fold.wrapping?.columns === columns) continue;
      fold.block = null;
      const job = fold.wrapping = { columns };
      cx.spawn(async cx => {
        const live = () => this.session === session && this.folds.get(key) === fold && fold.wrapping === job;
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
    if (previous && this.count) {
      const top = this.pending?.row ?? this.top(), anchor = previous.rows[top];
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
    const { ordinal, detail, patch } = plan.rows[at];
    this.index = promptAt(plan.starts, at);
    this.selected = key;
    const fold = this.folds.get(key) ?? { ordinal, data: patch };
    this.folds.set(key, fold);
    fold.open = !fold.open;
    if (fold.open && !fold.data && !fold.loading) {
      fold.loading = true;
      fold.failed = false;
      cx.spawn(async cx => {
        if (this.session !== session || this.folds.get(key) !== fold) return;
        if (settings()?.wsl) this.workReader ??= new ReadChannel(4000);
        const result = await codexWork(session.thread, session.cwd, ordinal, detail, this.workReader, cx).catch(() => null);
        if (this.session !== session || this.folds.get(key) !== fold) return;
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

  top(y = this.scroll.offset().y, step = this.step()) {
    return Math.max(0, Math.ceil(y / step - 0.01));
  }

  atBottom() {
    if (this.pending || !this.count || this.more()) return false;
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
    const pending = this.pending = { row };
    const timer = cx.timer.after(16, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      if (!this.plan) return;
      this.reveal(row);
      cx.notify();
    });
    pending.cancel = () => timer.cancel();
  }

  seek(index, cx) {
    if (index < 0 || index >= this.session.items.length) return;
    this.page = this.resume = this.center = this.pageCenter = null;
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
    if (this.session.returnToNative) return this.session.returnToNative(cx);
    this.motion(cx);
    this.page = this.resume = this.center = this.pageCenter = null;
    if (this.more()) return this.load(cx, 0, this.session.prompts.length - 1);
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

  lines(t, cell, height, zoom, cx, speed = 1) {
    if (!this.width) return div();
    this.reflow(transcriptColumns(this.width / zoom, cell, this.session.grid), cx);
    if (!this.plan && this.session.embedded) return div();
    if (!this.plan) return h_flex().size_full().justify_center().items_center().text_color(t.muted)
      .child(this.layout ? svg("mods/workspace-chrome/spinner.svg").size(16).spin(900) : "History unavailable");
    const { rows, starts } = this.plan;
    // Growing or shrinking a fold should keep the clicked header stationary.
    // Only a fresh layout needs to scroll back to the current question.
    if (!this.count) {
      if (this.follow) this.scroll.scroll_to_bottom();
      else if (this.session.embedded) {
        const half = Math.floor((this.session.height / height - 1) / 2);
        const center = this.center ?? (this.resumeRow() + half);
        this.pageCenter = this.center;
        this.scroll.scroll_to_item(Math.max(0, Math.min(rows.length - 1, center)), "center");
        this.center = null;
      } else this.restore(cx, this.resumeRow());
    }
    this.lineHeight = height;
    this.count = rows.length;
    // GPUI converts wheel lines using the list's line height. Keep each
    // text row on the terminal grid and leave pixel scrolling to GPUI.
    const wheelLine = (height * speed).toFixed(2) + "px";
    const textLine = height + "px";
    const id = "codex-lines";
    const session = this.session, items = session.items;
    const key = i => {
      if (rows[i].key) return rows[i].key;
      const at = promptAt(starts, i);
      return "line-" + items[at].ordinal + "-" + (i - starts[at]);
    };
    const lines = v_virtual_list(id, rows.length, height, key, range => {
      const result = [];
      for (let i = range.start; i < range.end; i++) {
        const row = rows[i];
        if (!row.text && !row.key) {
          const spacer = div().w_full().h(height);
          result.push(row.prompt ? spacer.bg(t.input) : spacer);
          continue;
        }
        const el = h_flex().w_full().h(height).line_height(textLine).items_center().whitespace_nowrap().overflow_hidden();
        if (row.prompt) el.bg(t.input);
        const indent = (row.indent || 0) + (row.key || row.marker ? 0 : 2);
        if (indent) el.pl(cell * indent);
        if (row.muted) el.text_color(t.dim);
        if (row.key) {
          const fold = this.folds.get(row.key);
          const marker = fold?.open ? (fold.block ? "▾" : "…") : "▸";
          if (this.selected === row.key) el.text_color(linkColor(t)).font_semibold();
          el.cursor_pointer().hover(s => s.text_color(linkColor(t)))
            .child(div().w(cell * 2).flex_none().child(marker))
            .child(div().min_w(0).truncate().child(row.text));
          if (fold?.failed) el.child(div().ml(8).text_color(t.blocked).child("Retry"));
        } else {
          if (row.marker) el.child(div().w(cell * 2).flex_none().text_color(row.prompt ? t.foreground : t.muted).child(row.marker));
          el.child(div().flex_none().child(row.text));
        }
        result.push(el);
      }
      return result;
    }).size_full().line_height(wheelLine).track_scroll(this.scroll)
      .on_item_click((key, cx) => { if (this.session === session) this.toggle(key, cx); });
    const padding = session.leftPadding ?? TRANSCRIPT_LEFT_PADDING;
    return div().absolute().inset_0()
      .child(div().absolute().inset_0().pl(padding).pr(12).line_height(wheelLine).child(lines))
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
  }

  render(t, latest, cx) {
    const prefs = settings();
    const { size, font, zoom, cell, height: fallback } = transcriptMetrics(prefs);
    const height = this.session?.grid?.height ?? fallback;
    const blue = linkColor(t);
    if (this.session?.embedded) {
      // This theme's UI colors differ from its terminal palette.
      if (prefs.theme === "loopy-monokai") t = { ...t, foreground: "#cecdcd", input: "#3f3e3a" };
      const lines = this.lines(t, cell, height, zoom, cx, prefs.terminal_scroll_speed);
      // Never draw an empty background over the native terminal.
      if (!this.plan?.rows.length) return div();
      return div().id("codex-folded").size_full().relative().overflow_hidden()
        .bg(t.background).text_color(t.foreground).font_family(font).text_size(size)
        .on_mouse_down("left", (_e, cx) => { this.motion(cx); cx.stop_propagation(); })
        // The tracker samples the post-scroll offset once per tick. A wheel
        // against a stationary edge can still retry a failed page read.
        .on_scroll_wheel((_e, cx) => { this.wheelPending = true; this.motion(cx); })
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
        .child(this.lines(t, cell, height, zoom, cx, prefs.terminal_scroll_speed)))
      .child(h_flex().mt(6).h(height).flex_none().items_center().justify_center()
        .child(h_flex().id("codex-bottom").h_full().px(cell).items_center().cursor_pointer()
          .font_family(font).text_size(size).bg(t.input).text_color(blue).whitespace_nowrap()
          .hover(s => s.bg(blue).text_color(t.background))
          .on_click((_e, cx) => { cx.stop_propagation(); latest(cx); })
          .child(BACK_TO_BOTTOM)));
  }
}
