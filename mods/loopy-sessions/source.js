// The sidebar and an attachment share the same read-only source viewer.
// Positions between chunks count Unicode characters in Python. Ranges within
// one unchanged chunk are native editor offsets (UTF-16).
import { div } from "gpui-kit";
import { Editor, EditorState, h_flex, v_flex } from "gpui-base";
import { agents } from "./reader.js";

function action(t, id, label, click) {
  return div().id("source-" + id).flex_none().px(6).py(4).rounded(4).text_color(t.accent)
    .cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => click(cx)).child(label);
}

export class SourceView {
  constructor(origin, request, back, quote) {
    this.origin = origin;
    this.request = request;
    this.back = back;
    this.quote = quote;
  }

  close() {
    this.closed = true;
    this.editor?.release();
    this.editor = null;
  }

  leave(cx) {
    this.close();
    this.back();
    cx.notify();
  }

  open(cx, location = this.origin) {
    if (this.closed || this.loading) return;
    const { row, snapshot } = this.origin;
    const { start, anchor, offset = 0, match, matchLength = 1, range } = location;
    const req = snapshot ? { op: "reference-preview", snapshot, start, offset }
      : { ...row, op: "preview", quote: anchor ? "source" : "browse", start, anchor, offset, match };
    this.loading = true;
    this.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const page = await this.request(req);
        if (this.closed) return;
        if (anchor && page.anchor !== anchor) throw Error("Original message changed.");
        const editor = EditorState.new({ value: page.text, readonly: true, font_size: 14,
          soft_wrap: true, line_numbers: false, folding: false });
        this.editor?.release();
        this.editor = editor;
        this.page = page;
        editor.focus();
        if (range) editor.set_selected_range(range);
        else if (match != null) {
          const chars = Array.from(page.text);
          const at = Math.max(0, match - page.offset);
          const from = chars.slice(0, at).join("").length;
          const length = chars.slice(at, at + matchLength).join("").length;
          editor.set_selected_range({ start: from, end: from + length });
        }
      } catch (err) { this.error = err.message; }
      finally {
        this.loading = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  select(cx) {
    const { start, end } = this.editor.selected_range();
    const { role, anchor, offset, text } = this.page;
    const part = text.slice(start, end);
    if (!part.trim() || /[\ud800-\udfff]/u.test(part)) this.error = "Select text in the message first.";
    else this.error = this.quote({ role, anchor, offset, text: part, range: { start, end } });
    if (this.error) return cx.notify();
    this.leave(cx);
  }

  render(t) {
    const page = this.page, agent = agents[this.origin.row.agent].label;
    const author = page?.role === "user" ? "You" : agent;
    const btn = (key, label, run) => action(t, key, label, run);
    const move = offset => cx => this.open(cx, { start: page.start, anchor: page.anchor, offset });
    return v_flex().id("session-source").w_full().min_w(0).min_h(0).gap(6).text_size(13).text_color(t.foreground)
      .child(h_flex().flex_none().items_center().gap(4)
        .child(btn("back", "‹ Back", cx => this.leave(cx)))
        .child(div().flex_1().truncate().min_w(0).font_semibold()
          .child(page ? author + " · #" + (page.start + 1) : agent))
        .when(!this.quote && !!page && !this.loading, el => el
          .when(page.start > 0, e => e.child(btn("prev", "Previous", cx => this.open(cx, { start: page.start - 1 }))))
          .when(page.later, e => e.child(btn("next", "Next", cx => this.open(cx, { start: page.start + 1 }))))))
      .when(!!this.editor, el => el.child(Editor.new(this.editor).text_size(14).w_full().flex_1().min_h(0)))
      .when(this.loading || !!this.error, el => el.child(div().text_color(this.error ? t.blocked : t.muted)
        .child(this.error || "Reading message…")))
      .when(!!page && !this.loading && (page.before != null || page.after != null), el => el
        .child(h_flex().flex_none().items_center().gap(4)
          .when(page.before != null, e => e.child(btn("before", "Earlier", move(page.before))))
          .child(div().flex_1().truncate().text_size(12).text_color(t.muted)
            .child((page.offset + 1) + " / " + page.length))
          .when(page.after != null, e => e.child(btn("after", "More", move(page.after))))))
      .when(!!this.quote && !!page && !this.loading, el => el.child(h_flex().flex_none().justify_end()
        .child(btn("quote", "Quote selection", cx => this.select(cx)))));
  }
}
