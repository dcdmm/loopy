// A file's line history. The output is tab-prefixed for source lines, so text
// looking like a Git record never becomes an argument to another command.
import { div } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { exec, checking, closeOverlay, focused, panes, run, setShared, settings, theme } from "herdr";
import { READ, oid } from "./git.js";
import { safePath } from "./workflow.js";

export function parseBlame(text) {
  let row;
  const rows = [];
  for (const line of text.split("\n")) {
    if (line[0] === "\t") {
      if (row) rows.push({ ...row, code: line.slice(1).replace(/\r$/, "").replaceAll("\t", "    ") });
      row = null;
      continue;
    }
    const split = line.indexOf(" "), name = line.slice(0, split), value = line.slice(split + 1);
    if (oid(name)) {
      const number = Number(value.split(" ")[1]);
      row = Number.isSafeInteger(number) && number > 0 ? { number, sha: /^0+$/.test(name) ? null : name } : null;
    } else if (row && name === "author") row.author = value;
    else if (row && name === "summary") row.subject = value;
    else if (row && name === "author-time" && /^\d{1,11}$/.test(value)) row.day = new Date(Number(value) * 1000).toISOString().slice(0, 10);
  }
  return rows;
}

const PAGE = 800;
export default class Blame {
  init(p, cx) {
    this.req = p.blame;
    this.overlay = p.overlay;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.scroll = VirtualListScrollHandle.new();
    this.rows = [];
    if (!checking()) this.read(1, cx);
  }
  read(first, cx) {
    const { root, on, path } = this.req;
    if (this.busy || !safePath(path)) return;
    this.busy = true; this.error = null;
    cx.spawn(async cx => {
      try {
        const result = await exec("git", [...READ, "--literal-pathspecs", "blame", "--line-porcelain",
          "-L", `${first},+${PAGE + 1}`, "--", path], { cwd: root, on });
        if (result.code !== 0) throw Error(result.stderr.trim() || "No line history");
        const lines = parseBlame(result.stdout);
        this.first = first;
        this.more = lines.length > PAGE;
        this.rows = lines.slice(0, PAGE);
        if (this.rows.length) this.scroll.scroll_to_item(0);
      } catch (e) { this.error = String(e.message ?? e); }
      this.busy = false;
      cx.notify();
    });
  }
  open(row) {
    const { root, on, tab, path } = this.req;
    if (!row.sha || !tab || focused()?.tab !== tab) return;
    const existing = panes().find(p => p.tab === tab && p.mod === "git-diff");
    closeOverlay(this.overlay);
    setShared("git-diff.open", { root, on, tab, at: Date.now(), source: { kind: "history", path, at: row.sha },
      ...(!existing ? { maximize: true } : {}) });
    if (existing) run("pane.focus", { pane: existing.pane });
    else run("pane.split", { direction: "right", mod: "git-diff", props: { tab } });
  }
  render() {
    const t = theme(), close = () => closeOverlay(this.overlay);
    const button = (label, click) => div().id(label).flex_none().cursor_pointer().rounded(5).px(9).py(5)
      .bg(t.raised).hover(s => s.bg(t.hover)).on_click((_, cx) => click(cx)).child(label);
    const top = h_flex().h(42).px(12).gap(8).items_center().flex_none().bg(t.surface)
      .child(div().font_semibold().child("Git Blame"))
      .child(div().flex_1().truncate().text_color(t.muted).child(this.req.path))
      .when(this.first > 1, e => e.child(button("Previous", cx => this.read(this.first - PAGE, cx))))
      .when(Boolean(this.more), e => e.child(button("Next", cx => this.read(this.first + PAGE, cx))))
      .child(button("Close", close));
    const box = v_flex().id("blame").track_focus(this.handle).size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } }).child(top);
    if (this.busy || this.error || !this.rows.length) return box.child(div().p(14).child(this.error || (this.busy ? "Reading history…" : "Empty file")));
    const family = settings().font_family;
    const list = v_virtual_list("git-blame", this.rows.length, 25, i => String(this.rows[i].number), range =>
      this.rows.slice(range.start, range.end).map(row => h_flex().w_full().h(25).px(10).gap(10).items_center().hover(s => s.bg(t.hover))
        .tooltip((row.subject || "Not committed") + "\n" + row.code)
        .when(Boolean(row.sha), e => e.cursor_pointer())
        .child(div().w(68).flex_none().font_family(family).text_color(t.accent).child(row.sha?.slice(0, 8) || "Working"))
        .child(div().w(116).flex_none().truncate().text_color(t.muted).child(row.author ?? ""))
        .child(div().w(78).flex_none().text_color(t.dim).child(row.day ?? ""))
        .child(div().w(44).flex_none().text_right().text_color(t.dim).child(String(row.number)))
        .child(div().flex_1().min_w(0).truncate().font_family(family).text_size(14).child(row.code.replaceAll(" ", "\u00a0")))))
      .track_scroll(this.scroll).size_full().on_item_click(id => {
        const row = this.rows[Number(id) - this.first];
        if (row) this.open(row);
      });
    return box.child(div().flex_1().min_h(0).relative().child(list)
      .child(Scrollbar.vertical("git-blame").viewport_from_layout().absolute().inset_0()));
  }
}
