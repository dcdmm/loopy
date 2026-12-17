// Loopy's repository graph lives in the diff pane. Commit inspection only reads
// Git objects. Opening a comparison hands immutable endpoints to the diff viewer.
import { div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { parseNumstat } from "./diff.js";
import { navigate } from "./navigation.js";
import { tracks, source, parseLog, logArgs, historyPage, PAGE, LIMIT, DISPLAY_LANES } from "./graph.js";

const ROW = 32, STEP = 16;
const chrome = name => `mods/workspace-chrome/${name}.svg`;
const ellipsis = text => div().min_w(0).truncate().child(text);
// Loopy Monokai uses the five VS Code bracket colors for branch lanes.
const tint = (t, n) => t[`branch${n % 5 + 1}`] ?? [t.ansi4, t.ansi5, t.ansi2, t.ansi3, t.ansi6, t.ansi1][n % 6];

function lanes(row, t, width, selected) {
  const x = i => i * STEP + 15;
  const color = tint(t, row.color);
  const strip = div().w(width).h(ROW).flex_none().relative().overflow_hidden();
  for (const edge of row.edges) {
    const start = edge.half === "bottom" ? ROW / 2 : 0;
    const end = edge.half === "top" ? ROW / 2 : ROW;
    const a = x(edge.from), b = x(edge.to);
    if (Math.min(a, b) >= width) continue;
    const p = PathBuilder.stroke(2).move_to(a, start);
    if (a === b) p.line_to(b, end);
    else p.cubic_bezier_to(b, end, a, start + 10, b, end - 10);
    strip.child(globalThis.window.paint_path(p.build(), tint(t, edge.color)).absolute().inset_0());
  }
  const ring = row.parents.length > 1 || row.refs.some(r => r.type === "head");
  const size = ring || selected ? 12 : 9;
  if (x(row.node) >= width) return strip.child(div().absolute().right(0).top(7).text_color(color).child("…"));
  return strip.child(div().absolute().top((ROW - size) / 2).left(x(row.node) - size / 2)
    .size(size).rounded(8).border_2().border_color(color).bg(ring ? t.background : color)
    .when(selected && ring, e => e.child(div().absolute().inset(2).rounded(4).bg(color))));
}

function badge(ref, t) {
  const c = ref.type === "head" ? t.accent : ref.type === "tag" ? t.ansi3 : ref.type === "remote" ? t.ansi5 : t.ansi6;
  return h_flex().max_w(145).min_w(0).h(19).gap(4).items_center().px(6).rounded(4).text_size(11)
    .text_color(c).bg(c + "20")
    .when(ref.type !== "tag", e => e.child(svg(chrome("git-branch")).size(11).flex_none()))
    .child(ellipsis(ref.name));
}

export default class GraphView {
  constructor(repo, git) {
    this.repo = repo;
    this.git = git;
    this.scroll = VirtualListScrollHandle.new();
    this.filesScroll = VirtualListScrollHandle.new();
    this.all = true;
    this.page = null;
    this.rows = [];
    this.selected = null;
    this.base = null;
    this.width = 1;
  }

  refresh(cx, more = false) {
    const request = this.request = {};
    this.error = null;
    this.loading = true;
    const previous = more ? this.page : null;
    cx.spawn(async cx => {
      try {
        const log = await this.git(logArgs(this.all, PAGE, previous?.items.length));
        if (request !== this.request) return;
        if (log.code) throw new Error(log.stderr.trim() || "Could not load Git history.");
        const page = historyPage(previous, parseLog(log.stdout));
        if (!page) return this.refresh(cx);
        this.page = page;
        this.more = Boolean(page.next);
        const { rows, width } = tracks(page.items);
        this.rows = rows;
        this.width = width;
        const here = rows.find(r => r.sha === this.selected?.sha);
        const row = here ?? rows.find(r => r.refs.some(ref => ref.type === "head")) ?? rows[0];
        if (!here) this.scroll.scroll_to_item(Math.max(0, rows.indexOf(row)), "center");
        if (previous && here) this.selected = here;
        else this.select(row, cx);
      } catch (e) {
        if (this.request === request) this.error = e.message ?? String(e);
      } finally {
        if (this.request === request) this.loading = false;
        cx.notify();
      }
    });
  }

  nearEnd(cx) {
    if (!this.more || this.loading || this.rows.length >= LIMIT || this.error) return;
    const height = this.scroll.content_size().height, view = this.scroll.viewport_size().height;
    if (height > view && view && this.scroll.offset().y + view >= height - Math.max(view, ROW * 12)) this.refresh(cx, true);
  }

  select(row, cx, reveal = false) {
    if (this.selected?.sha !== row?.sha) this.parent = 0;
    this.selected = row;
    if (reveal && row) this.scroll.scroll_to_item(this.rows.indexOf(row), "center");
    this.details(cx);
    cx.notify();
  }

  // Each selection has its own read. An earlier result must not replace the
  // current file list if a slow machine returns it out of order.
  details(cx) {
    const read = this.read = {};
    this.files = null;
    this.problem = null;
    this.filesScroll.scroll_to_item(0);
    if (!this.selected || this.base === this.selected.sha) return;
    const s = this.source();
    const args = ["--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z"];
    const revisions = s.kind === "compare" ? [s.from, s.to] : [s.parent, s.sha];
    cx.spawn(async cx => {
      try {
        const result = await this.git(revisions[0]
          ? ["diff", ...args, ...revisions, "--"]
          : ["diff-tree", "--root", "-r", "--no-commit-id", ...args, s.sha, "--"]);
        if (read !== this.read) return;
        if (result.code) throw new Error(result.stderr.trim() || "Could not read changed files.");
        this.files = Object.entries(parseNumstat(result.stdout)).map(([path, counts]) => ({ path, ...counts }));
      } catch (e) {
        if (read === this.read) this.problem = e.message ?? String(e);
      } finally { cx.notify(); }
    });
  }

  source() { return source(this.selected, this.base, this.parent); }

  command(name, cx, viewer) {
    if (name === "refresh") return this.refresh(cx);
    if (name === "scope") {
      this.all = !this.all;
      this.page = null;
      this.more = false;
      this.base = null;
      this.rows = []; this.selected = null;
      return this.refresh(cx);
    }
    if (name === "more" && this.more && !this.loading && this.rows.length < LIMIT) return this.refresh(cx, true);
    if (name === "work") return viewer.take({ ...this.repo, source: { kind: "work" } }, cx);
    const row = this.selected;
    if (!row) return;
    if (name === "next" || name === "prev") {
      const to = this.rows.indexOf(row) + (name === "next" ? 1 : -1);
      if (this.rows[to]) this.select(this.rows[to], cx, true);
      else if (to === this.rows.length) this.command("more", cx, viewer);
    } else if (name === "base") {
      this.base = this.base ? null : row.sha;
      this.details(cx);
    } else if (name === "parent" && row.parents.length > 1) {
      this.parent = (this.parent + 1) % row.parents.length;
      this.details(cx);
    } else if (name === "copy") {
      cx.write_to_clipboard(row.sha);
      this.copied = row.sha;
      cx.timer.after(1400, cx => { this.copied = null; cx.notify(); });
    } else if (name === "open" && this.base !== row.sha) {
      viewer.take({ ...this.repo, source: this.source() }, cx);
    } else if (name === "files") {
      viewer.findCommit(this);
    }
  }

  render(t, viewer) {
    const w = viewer.width(), small = w < 650, slim = w < 460;
    const button = (cmd, label, icon, tip, on = false) =>
      viewer.button(t, "graph-" + cmd, icon && chrome(icon), tip, cmd, { label, on });
    const root = this.repo.root.split(/[\\/]/).pop();
    const top = h_flex().h(40).flex_none().items_center().gap(6).px(10).border_b(1).border_color(t.border)
      .child(button("graph", "", "chevron-left", "Back to diff (G)"))
      .child(svg(chrome("git-branch")).size(15).flex_none().text_color(t.accent))
      .child(div().flex_none().font_semibold().child("Git Graph"))
      .child(ellipsis(small ? "" : root).flex_1().text_color(t.dim))
      .child(button("scope", this.all ? "All refs" : "HEAD", null, "Switch between all refs and the current history", !this.all))
      .child(button("files", small ? "" : "Find", "search", "Find a commit by message, author, ref or SHA (F)"))
      .child(button("refresh", "↻", null, "Refresh history (R)"))
      .when(!slim, e => e.child(button("work", "Changes", "git-compare", "Show uncommitted changes")))
      .child(viewer.paneControls(t));
    const rows = this.rows, selected = this.selected;
    const width = Math.max(36, Math.min(30 + (Math.min(DISPLAY_LANES, this.width) - 1) * STEP, Math.floor(w * 0.34)));
    const graph = v_flex().flex_1().min_h(0).min_w(0).child(top);
    if (this.error || !rows.length) return graph.child(div().p(16).text_color(this.error ? t.ansi1 : t.muted)
      .child(this.error || (this.loading ? "Reading history…" : "No commits in this repository yet.")));
    const current = rows.find(r => r.refs.some(ref => ref.type === "head"));
    const summary = h_flex().h(27).flex_none().px(12).gap(8).items_center().bg(t.surface).text_size(11).text_color(t.muted)
      .child(ellipsis(this.loading ? "Reading…" : `${rows.length}${this.more ? "+" : ""} commits`).flex_none())
      .child(ellipsis(current?.refs[0]?.name ?? "").text_color(t.accent).flex_1())
      .when(Boolean(this.base), e => e.child(ellipsis("Base " + this.base.slice(0, 8)).text_color(t.ansi3)))
      .when(!small, e => e.child(div().w(125).child("Author")).child(div().w(88).child("Date")))
      .child(div().w(66).child("Commit"));
    const list = v_virtual_list("graph-list", rows.length + Number(this.more), ROW, i => rows[i]?.sha ?? "more", range => {
      const out = [];
      for (let i = range.start; i < range.end; i++) {
        const row = rows[i];
        if (!row) {
          out.push(h_flex().w_full().h(ROW).items_center().px(12).cursor_pointer().text_color(t.accent)
            .child(rows.length >= LIMIT ? `Showing the newest ${LIMIT} commits` : this.loading ? "Reading…" : "Load older commits"));
          continue;
        }
        const active = selected?.sha === row.sha;
        const refs = row.refs.slice(0, small ? 1 : 2);
        out.push(h_flex().w_full().h(ROW).flex_none().pr(12).gap(8).items_center().cursor_pointer()
          .when(active, e => e.bg(t.list_selection ?? t.selected))
          .child(lanes(row, t, width, active))
          .when(this.base === row.sha, e => e.child(div().flex_none().text_size(10).text_color(t.ansi3).child("BASE")))
          .children(refs.map(ref => badge(ref, t)))
          .when(row.refs.length > refs.length, e => e.child(div().text_size(10).text_color(t.muted).child("+" + (row.refs.length - refs.length))))
          .child(ellipsis(row.subject).flex_1().when(active, e => e.font_medium()))
          .when(!small, e => e.child(ellipsis(row.author).w(125).flex_none().text_size(11.5).text_color(t.muted))
            .child(div().w(88).flex_none().text_size(11).text_color(active ? t.muted : t.dim).child(row.day)))
          .child(div().w(66).flex_none().text_size(11.5).text_color(t.muted).child(row.sha.slice(0, 8))));
      }
      return out;
    }).track_scroll(this.scroll).size_full().on_item_click((id, cx) => {
      viewer.handle.focus();
      if (id === "more") this.command("more", cx, viewer);
      else {
        const row = rows.find(r => r.sha === id);
        if (row) this.select(row, cx);
      }
      cx.notify();
    }).on_item_secondary_click(id => {
      const row = rows.find(r => r.sha === id);
      if (row) navigate("commit-menu", {
        root: this.repo.root, on: this.repo.on ?? null, sha: row.sha, subject: row.subject,
        branches: row.refs.filter(r => r.type !== "tag").map(r => r.name), selected: selected?.sha ?? null,
        selectedOlder: rows.indexOf(selected) > rows.indexOf(row),
      });
    });
    graph.child(summary).child(div().flex_1().min_h(0).relative()
      .on_scroll_wheel((_e, cx) => this.nearEnd(cx))
      .child(list).child(Scrollbar.vertical("graph-list").viewport_from_layout().absolute().inset_0()));
    if (!selected) return graph;
    const choosing = this.base === selected.sha, compare = this.base && !choosing;
    const title = [selected.author, selected.day, selected.sha.slice(0, 8), ...selected.refs.map(r => r.name)].join("  ·  ");
    const total = this.files?.length;
    const bar = v_flex().flex_none().px(12).py(6).gap(4).border_t(1).border_color(t.border).bg(t.surface)
      .child(h_flex().items_center().gap(6)
        .child(ellipsis(selected.subject).font_semibold().flex_1())
        .when(!this.base && selected.parents.length > 1, e => e.child(button("parent",
          `Parent ${this.parent + 1}/${selected.parents.length}`, null, "Compare to the next merge parent")))
        .child(button("base", this.base ? "Clear base" : "Set base", null, "Pick one commit, then another to compare", !!this.base))
        .when(!choosing, e => e.child(button("open", compare ? "Compare" : "Open Diff",
          slim ? null : "git-compare", "Open these changes (Enter)", true))))
      .child(h_flex().items_center().gap(6)
        .child(ellipsis(choosing ? "Choose another commit to compare" : title).flex_1().text_size(11.5).text_color(t.muted))
        .when(!choosing && !slim && total > 0, e => e.child(div().text_size(11).text_color(t.muted)
          .child(`${total} file${total === 1 ? "" : "s"}`)))
        .child(button("copy", this.copied === selected.sha ? "Copied" : "Copy SHA", null, selected.sha)));
    graph.child(bar);
    if (choosing) return graph;
    const files = this.files;
    if (!files?.length) return graph.child(div().px(12).py(8).text_color(t.dim)
      .child(this.problem || (files ? "No file changes" : "Reading changes…")));
    const fileRows = v_virtual_list("graph-files", files.length, 26, i => String(i), range =>
      files.slice(range.start, range.end).map(file => h_flex().w_full().h(26).items_center().gap(7).px(14).cursor_pointer()
        .child(viewer.fileGlyph(t, file.path))
        .child(ellipsis(file.path).flex_1().text_size(12)).child(viewer.counts(t, file))))
      .track_scroll(this.filesScroll).size_full().on_item_click((key, cx) => {
        if (this.files !== files) return;
        viewer.handle.focus();
        viewer.take({ ...this.repo, source: this.source(), path: files[Number(key)].path }, cx);
        cx.notify();
      });
    return graph.child(div().h(Math.min(136, 26 * files.length)).max_h("27%").flex_none().relative()
      .child(fileRows).child(Scrollbar.vertical("graph-files").viewport_from_layout().absolute().inset_0()));
  }
}
