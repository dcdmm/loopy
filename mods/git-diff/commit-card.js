import { div } from "gpui-kit";
import { h_flex, v_flex, Popup } from "gpui-base";
import { settings } from "herdr";
import { commitInfo, commitStats, commitTotals, STATS_BATCH, oid, when } from "./git.js";

const stamp = date => date.replace("T", " ").replace(/([+-]\d\d:\d\d)$/, " $1");
const identity = (name, mail) => mail ? name + " <" + mail + ">" : name;
const DWELL = 70, LEAVE = 150;

function content(t, id, row, refs, info) {
  const card = v_flex().w(410).p(12).gap(8).rounded(8).border_1().border_color(t.border)
    .bg(t.popover ?? t.background).text_color(t.foreground).text_size(13);
  // Even a log page with only subjects uses the same card while Git reads
  // a long message. Only the fields that were missing need to change.
  const [subject, ...body] = (info?.message ?? row.subject).split("\n");
  const rest = body.join("\n").replace(/^(?:\r?\n)+/, "");
  const muted = text => div().flex_none().text_color(t.muted).text_size(12).child(text);
  const rule = () => div().w_full().h(1).flex_none().bg(t.border);
  const different = info && (info.author !== info.committer || info.email !== info.address || info.date !== info.committed);
  return card.child(v_flex().id(id + "-scroll").w_full().max_h(352).overflow_y_scrollbar().gap(6)
    .child(div().flex_none().font_medium().child(info ? identity(info.author, info.email) : row.author))
    .child(muted(info ? stamp(info.date) : row.day || when(row.time)))
    .when(Boolean(different), e => e.child(muted("Committed by " + identity(info.committer, info.address) + " · " + stamp(info.committed))))
    .child(rule())
    .child(div().flex_none().font_semibold().text_size(14).child(subject || row.subject))
    .when(Boolean(rest), e => e.child(div().flex_none().line_height("19px").child(rest)))
    .when(refs.length > 0, e => e.child(div().flex_none().text_size(12).text_color(t.accent)
      .child(refs.map(r => r.name).join("  ·  "))))
    .child(rule())
    // Keep the message and SHA in place when the asynchronous counts arrive.
    .child(h_flex().h(19).flex_none().items_center().gap(8).when(info?.files != null, e => e
      .child(div().child(info.files + (info.files === 1 ? " file changed" : " files changed")))
      .child(div().text_color(t.git_added ?? t.ansi2).child("+" + info.add))
      .child(div().text_color(t.git_deleted ?? t.ansi1).child("−" + info.del))))
    .child(muted(row.sha).font_family(t.mono ?? settings()?.font_family ?? "JetBrains Mono"))
    .when(row.parents.length > 0, e => e.child(muted((row.parents.length > 1 ? "Parents " : "Parent ") + row.parents.join("\n")))));
}

// One cache per graph. A hover never selects a commit or loads its file list.
export class CommitCards {
  constructor(read, files, anchor, local) {
    this.read = read;
    this.files = files;
    this.anchor = anchor;
    this.local = local;
    this.cache = new Map();
  }

  remember(sha, info) {
    if (!this.cache.has(sha) && this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(sha, info);
  }

  known(row) {
    if (this.cache.has(row.sha)) return true;
    const files = row.info && this.files(row.sha);
    if (!files) return false;
    this.remember(row.sha, { ...row.info, ...commitTotals(files) });
    return true;
  }

  // Start after layout, independently of the log read. During fast scrolling
  // keep only the newest window behind the one Git is already reading.
  warm(rows, scroll, pitch, cx, index) {
    if (!this.local) return;
    const first = Math.floor(scroll.offset().y / pitch);
    const count = Math.min(STATS_BATCH - 4, Math.ceil(scroll.viewport_size().height / pitch) || 12);
    const start = Math.max(first, (index ?? first) - count + 1);
    if (this.range?.rows === rows && this.range.start <= start && this.range.end >= start + count) return;
    this.range = { rows, start: Math.max(0, start - 2), end: start + count + 2 };
    if (!this.batch) this.fetch(cx);
  }

  fetch(cx) {
    const range = this.range;
    const rows = range.rows.slice(range.start, range.end).filter(row => row.info && oid(row.sha) && !this.known(row));
    if (!rows.length) return;
    const ids = rows.map(row => row.sha);
    const batch = this.batch = { ids };
    cx.spawn(async cx => {
      try {
        const stats = await commitStats(this.read, ids);
        for (const row of rows) this.remember(row.sha, { ...row.info, ...stats.get(row.sha) });
        if (stats.has(this.visible?.sha)) cx.notify();
      } catch {
        // A failed or truncated batch can still be read one commit at a time.
      }
      this.batch = null;
      if (batch.waiting && batch.waiting.sha === this.visible?.sha) this.load(batch.waiting, cx);
      if (this.range && this.range !== range) this.fetch(cx);
    });
  }

  load(row, cx) {
    const sha = row.sha;
    if (this.known(row)) return;
    if (this.batch?.ids.includes(sha)) {
      this.batch.waiting = row;
      return;
    }
    this.remember(sha, null);
    cx.spawn(async cx => {
      try {
        const info = await commitInfo(this.read, sha, this.files(sha), row.info);
        if (this.cache.has(sha)) this.cache.set(sha, info);
        if (this.visible?.sha === sha) cx.notify();
      } catch {
        this.cache.delete(sha);
      }
    });
  }

  cancel() {
    this.timer?.cancel();
    this.hide?.cancel();
    this.wheel?.cancel();
    this.timer = this.hide = this.wheel = null;
    this.pointed = this.visible = this.over = null;
    this.range = null;
  }

  enter(part) {
    this.hide?.cancel();
    this.wheel?.cancel();
    this.hide = this.wheel = null;
    this.over = part;
  }

  leave(part, cx) {
    // A wheel gesture can begin on a non-commit row with no active hover.
    if (part === "list") {
      this.wheel?.cancel();
      this.wheel = null;
    }
    // Entry can precede the exit of the adjacent trigger or the popup.
    if (this.over !== part) return;
    this.over = null;
    if (!this.visible) return this.cancel();
    this.hide = cx.timer.after(LEAVE, cx => {
      this.hide = null;
      this.cancel();
      cx.notify();
    });
  }

  point(row, cx, index = 0) {
    const sha = row?.sha, part = index < 0 ? "title" : "list";
    if (!oid(sha)) {
      const shown = this.visible;
      this.cancel();
      if (shown) cx.notify();
      return;
    }
    const same = this.over === part && this.pointed === sha;
    this.enter(part);
    if (same) return;
    this.timer?.cancel();
    this.timer = null;
    this.pointed = sha;
    // First entry waits briefly. Once open, move the same surface in the
    // current frame. Only fetch missing stats after the pointer settles.
    const show = cx => {
      this.visible = { sha, index };
      cx.notify();
    };
    if (this.visible) {
      const ready = this.known(row);
      show(cx);
      if (ready) return;
    }
    this.timer = cx.timer.after(DWELL, cx => {
      this.timer = null;
      if (this.pointed !== sha) return;
      if (!this.visible) show(cx);
      this.load(row, cx);
    });
  }

  surface(t, row, refs) {
    const info = this.cache.get(row.sha) ?? row.info;
    return content(t, "commit-row-" + row.sha, row, refs, info)
      .id("commit-card-surface")
      .on_hover((over, cx) => over ? this.enter("card") : this.leave("card", cx))
      .on_mouse_move((_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation());
  }

  // The popup belongs to the viewport, outside the virtual rows. Recycling
  // a row cannot start another native open/close cycle.
  viewport(t, rows, scroll, height, nearEnd, { more = false, refs = row => row.refs } = {}) {
    const zoom = Number(settings()?.zoom) || 1;
    const count = rows.length + Number(more);
    const step = () => {
      // Each row is snapped to window pixels. Accumulated rounding can be
      // several rows deep in a zoomed history. Include the "more" row.
      const total = scroll.content_size().height;
      return total > scroll.viewport_size().height && Math.abs(total / count - height) <= 1
        ? total / count : Math.round(height * zoom) / zoom;
    };
    const move = (y, cx) => {
      const pitch = step(), index = Math.floor((scroll.offset().y + y / zoom) / pitch);
      if (rows[index]?.sha !== this.pointed) this.warm(rows, scroll, pitch, cx, index);
      this.point(rows[index], cx, index);
    };
    const viewport = div().flex_1().min_h(0).relative()
      .on_size_change((_size, cx) => this.warm(rows, scroll, step(), cx))
      .on_mouse_move((e, cx) => move(e.local_position.y, cx))
      .on_hover((over, cx) => over ? this.warm(rows, scroll, step(), cx) : this.leave("list", cx))
      .on_scroll_wheel((e, cx) => {
        nearEnd(cx);
        if (!e.local_position) return this.leave("list", cx);
        if (this.timer && this.over === "list") {
          this.timer.cancel();
          this.timer = this.pointed = null;
        }
        // Read the new offset after layout, at most once per frame.
        this.wheelY = e.local_position.y;
        this.wheel ??= cx.timer.after(16, cx => {
          this.wheel = null;
          move(this.wheelY, cx);
        });
      });
    const active = this.visible;
    if (!active || active.index < 0) return viewport;
    const index = rows[active.index]?.sha === active.sha ? active.index : rows.findIndex(row => row.sha === active.sha);
    if (index < 0) return viewport;
    const pitch = step(), y = (index + 0.5) * pitch - scroll.offset().y;
    const viewportHeight = scroll.viewport_size().height;
    if (y < -pitch / 2 || y >= viewportHeight + pitch / 2) return viewport;
    const row = rows[index];
    // Keep the heading steady across different message heights. Move only
    // the anchor, so neither the text nor the counts wait for an animation.
    const top = Math.max(0, Math.min(y - 72, viewportHeight - 180));
    return viewport.child(div().id("commit-card-anchor").absolute().right(-6).top(top)
      .transition("top", { duration: 55, easing: "ease-out" })
      .child(Popup.new("commit-list-card", div().size(1)).anchor("top_left")
        .content(this.surface(t, row, refs(row) ?? []))));
  }

  title(t, trigger, row, refs) {
    trigger.on_hover((over, cx) => over ? this.point(row, cx, -1) : this.leave("title", cx));
    const popup = Popup.new("commit-title-" + row.sha, trigger).anchor(this.anchor).w_full();
    if (this.visible?.index === -1 && this.visible.sha === row.sha) popup.content(this.surface(t, row, refs));
    return popup;
  }
}
