import { div } from "gpui-kit";
import { h_flex, v_flex, HoverCard } from "gpui-base";
import { settings } from "herdr";
import { commitInfo, oid, when } from "./git.js";

const stamp = date => date.replace("T", " ").replace(/([+-]\d\d:\d\d)$/, " $1");
const identity = (name, mail) => mail ? name + " <" + mail + ">" : name;

function content(t, id, row, refs, info) {
  const card = v_flex().w(410).p(12).gap(8).rounded(8).border_1().border_color(t.border)
    .bg(t.popover ?? t.background).text_color(t.foreground).text_size(13);
  if (!info) return card.child(div().child(row.subject)).child(div().text_color(t.muted)
    .child([row.author, row.day || when(row.time), row.sha.slice(0, 8)].filter(Boolean).join(" · ")));

  const [subject, ...body] = info.message.split("\n");
  const rest = body.join("\n").replace(/^(?:\r?\n)+/, "");
  const muted = text => div().flex_none().text_color(t.muted).text_size(12).child(text);
  const rule = () => div().w_full().h(1).flex_none().bg(t.border);
  const different = info.author !== info.committer || info.email !== info.address || info.date !== info.committed;
  return card.child(v_flex().id(id + "-scroll").w_full().max_h(352).overflow_y_scrollbar().gap(6)
    .child(div().flex_none().font_medium().child(identity(info.author, info.email)))
    .child(muted(stamp(info.date)))
    .when(different, e => e.child(muted("Committed by " + identity(info.committer, info.address) + " · " + stamp(info.committed))))
    .child(rule())
    .child(div().flex_none().font_semibold().text_size(14).child(subject || row.subject))
    .when(Boolean(rest), e => e.child(div().flex_none().line_height("19px").child(rest)))
    .when(refs.length > 0, e => e.child(div().flex_none().text_size(12).text_color(t.accent)
      .child(refs.map(r => r.name).join("  ·  "))))
    .child(rule())
    .when(info.files != null, e => e.child(h_flex().flex_none().items_center().gap(8)
      .child(div().child(info.files + (info.files === 1 ? " file changed" : " files changed")))
      .child(div().text_color(t.git_added ?? t.ansi2).child("+" + info.add))
      .child(div().text_color(t.git_deleted ?? t.ansi1).child("−" + info.del))))
    .child(muted(row.sha).font_family(t.mono ?? settings()?.font_family ?? "JetBrains Mono"))
    .when(row.parents.length > 0, e => e.child(muted((row.parents.length > 1 ? "Parents " : "Parent ") + row.parents.join("\n")))));
}

// One cache per graph. A hover never selects a commit or loads its file list.
export class CommitCards {
  constructor(read, files, anchor) {
    this.read = read;
    this.files = files;
    this.anchor = anchor;
    this.cache = new Map();
  }

  cancel() {
    this.timer?.cancel();
    this.timer = null;
    this.pointed = null;
  }

  point(row, cx) {
    const sha = row?.sha;
    if (this.pointed === sha) return;
    this.cancel();
    if (!oid(sha)) return;
    this.pointed = sha;
    if (this.cache.has(sha)) {
      if (this.visible !== sha) { this.visible = sha; cx.notify(); }
      return;
    }
    this.timer = cx.timer.after(50, cx => {
      this.timer = null;
      this.visible = sha;
      if (row.info) cx.notify();
      if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(sha, null);
      cx.spawn(async cx => {
        try {
          const info = await commitInfo(this.read, sha, this.files(sha), row.info);
          if (this.cache.has(sha)) this.cache.set(sha, info);
          if (this.visible === sha) cx.notify();
        } catch {
          this.cache.delete(sha);
        }
      });
    });
  }

  // Herdr forbids event handlers in virtual rows. Track the pointer once on
  // the viewport, converting window pixels to the scroll handle's units.
  viewport(rows, scroll, height, nearEnd, more = false) {
    const zoom = Number(settings()?.zoom) || 1;
    const count = rows.length + Number(more);
    const at = y => {
      // Each row is snapped to window pixels. Accumulated rounding can be
      // several rows deep in a zoomed history. Include the "more" row.
      const total = scroll.content_size().height;
      const step = total > scroll.viewport_size().height && Math.abs(total / count - height) <= 1
        ? total / count : Math.round(height * zoom) / zoom;
      return rows[Math.floor((scroll.offset().y + y / zoom) / step)];
    };
    return div().flex_1().min_h(0).relative()
      .on_mouse_move((e, cx) => this.point(at(e.local_position.y), cx))
      .on_hover(over => { if (!over) this.cancel(); })
      .on_scroll_wheel((e, cx) => {
        this.cancel();
        nearEnd(cx);
        // Wait for the scroll handle to reflect the new row under a still pointer.
        if (e.local_position) this.timer = cx.timer.after(50, cx => this.point(at(e.local_position.y), cx));
      });
  }

  wrap(t, trigger, row, refs, title = false) {
    const id = (title ? "commit-title-" : "commit-row-") + row.sha;
    if (title) trigger.on_hover((over, cx) => over ? this.point(row, cx) : this.cancel());
    // Keep the last card intact while the pointer crosses onto it. Other
    // virtual rows need only a small fallback while a read is pending.
    const info = this.visible === row.sha ? this.cache.get(row.sha) ?? row.info : null;
    return HoverCard.new(id).anchor(this.anchor).open_delay(80).close_delay(150)
      .trigger(trigger).content(content(t, id, row, refs, info));
  }
}
