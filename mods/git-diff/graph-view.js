// Loopy's repository graph lives in the diff pane. Commit inspection only reads
// Git objects. Opening a comparison hands immutable endpoints to the diff viewer.
import { div, svg, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { fileLabel } from "./file-row.js";
import { parseNumstat } from "./diff.js";
import { navigate } from "./navigation.js";
import { tracks, source, parseLog, logArgs, historyPage, PAGE, LIMIT, DISPLAY_LANES } from "./graph.js";

const ROW = 27, STEP = 14, FILE_ROW = 25;
const icon = name => "mods/git-diff/" + name + ".svg";

// Keep the message column usable when the window is split. A short log also
// needs a few complete rows above the selected commit's files.
function graphLayout(width, height, lanes) {
  const side = width >= 920 && height >= 320 ? Math.min(380, Math.round(width * 0.31)) : 0;
  const grid = width - side;
  const author = grid >= 580 ? Math.min(142, Math.round(grid * 0.16)) : 0;
  const date = grid >= 640 ? 80 : 0;
  const sha = grid >= 420 ? 66 : 0;
  const track = Math.max(30, Math.min(28 + (Math.min(DISPLAY_LANES, lanes) - 1) * STEP, Math.floor(grid * 0.26)));
  const available = grid - track - author - date - sha - 50;
  return { side, author, date, sha, track, labels: available >= 430 ? 2 : available >= 200 ? 1 : 0 };
}

const chrome = name => `mods/workspace-chrome/${name}.svg`;
const ellipsis = text => div().min_w(0).truncate().child(text);
// Loopy Monokai uses the five VS Code bracket colors for branch lanes.
const tint = (t, n) => t[`branch${n % 5 + 1}`] ?? [t.ansi4, t.ansi5, t.ansi2, t.ansi3, t.ansi6, t.ansi1][n % 6];

function lanes(row, t, width, selected) {
  const x = i => i * STEP + 14;
  const color = tint(t, row.color);
  const strip = div().w(width).h(ROW).flex_none().relative().overflow_hidden();
  for (const edge of row.edges) {
    const start = edge.half === "bottom" ? ROW / 2 : 0;
    const end = edge.half === "top" ? ROW / 2 : ROW;
    const a = x(edge.from), b = x(edge.to);
    if (Math.min(a, b) >= width) continue;
    const p = PathBuilder.stroke(1.6).move_to(a, start);
    if (a === b) p.line_to(b, end);
    else p.cubic_bezier_to(b, end, a, start + 8, b, end - 8);
    strip.child(globalThis.window.paint_path(p.build(), tint(t, edge.color)).absolute().inset_0());
  }
  const ring = row.parents.length > 1 || row.refs.some(r => r.type === "head");
  const size = ring || selected ? 10 : 8;
  if (x(row.node) >= width) return strip.child(div().absolute().right(0).top(7).text_color(color).child("…"));
  return strip.child(div().absolute().top((ROW - size) / 2).left(x(row.node) - size / 2)
    .size(size).rounded(8).border_2().border_color(color).bg(ring ? t.background : color)
    .when(selected && ring, e => e.child(div().absolute().inset(2).rounded(4).bg(color))));
}

function badge(ref, t) {
  const c = ref.type === "head" ? t.accent : ref.type === "tag" ? t.ansi3 : ref.type === "remote" ? t.ansi5 : t.ansi6;
  return h_flex().max_w(136).min_w(0).h(18).gap(4).items_center().px(5).rounded(4).text_size(11)
    .text_color(c).bg(c + "20")
    .child(svg(ref.type === "tag" ? icon("tag") : ref.type === "remote" ? icon("remote") : chrome("git-branch")).size(11).flex_none())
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
    const columns = graphLayout(w, viewer.height(), this.width);
    const button = (cmd, label, glyph, tip, on = false) =>
      viewer.button(t, "graph-" + cmd, glyph, tip, cmd, { label, on });
    const root = this.repo.root.split(/[\\/]/).pop();
    const top = h_flex().h(36).flex_none().items_center().gap(5).px(9).border_b(1).border_color(t.border)
      .child(button("graph", "", chrome("chevron-left"), "Back to diff (G)"))
      .when(w >= 390, e => e.child(svg(icon("graph")).size(15).flex_none().text_color(t.accent)))
      .child(div().min_w(0).truncate().font_semibold().child(w >= 390 ? "Git Graph" : "Graph"))
      .child(ellipsis(small ? "" : root).flex_1().text_color(t.dim))
      .child(button("scope", this.all ? "All refs" : "HEAD", null, "Switch between all refs and the current history", !this.all))
      .child(button("files", small ? "" : "Find", chrome("search"), "Find a commit by message, author, ref or SHA (F)"))
      .child(button("refresh", "", icon("fetch"), "Refresh history (R)"))
      .when(!slim, e => e.child(button("work", "Changes", chrome("git-compare"), "Show uncommitted changes")))
      .child(viewer.paneControls(t));
    const rows = this.rows, selected = this.selected;
    const graph = v_flex().size_full().min_h(0).min_w(0).child(top);
    if (this.error || !rows.length) return graph.child(div().p(16).text_color(this.error ? t.ansi1 : t.muted)
      .child(this.error || (this.loading ? "Reading history…" : "No commits in this repository yet.")));
    const summary = h_flex().h(27).flex_none().pl(12).pr(12).gap(8).items_center().bg(t.chrome)
      .border_b(1).border_color(t.border).text_size(11.5).text_color(t.muted)
      .child(div().font_semibold().text_size(12).child("Commits"))
      .child(ellipsis(this.loading ? "…" : String(rows.length) + (this.more ? "+" : "")).text_color(t.dim))
      .child(div().flex_1())
      .when(Boolean(this.base), e => e.child(ellipsis("Base " + this.base.slice(0, 8)).text_color(t.accent)))
      .when(columns.author > 0, e => e.child(div().w(columns.author).flex_none().child("Author")))
      .when(columns.date > 0, e => e.child(div().w(columns.date).flex_none().child("Date")))
      .when(columns.sha > 0, e => e.child(div().w(columns.sha).flex_none().child("Hash")));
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
        const refs = row.refs.slice(0, columns.labels);
        out.push(h_flex().id("graph-commit-" + row.sha).w_full().h(ROW).flex_none().pr(12).gap(8).items_center().cursor_pointer()
          .tooltip(row.subject).when(active, e => e.bg(t.list_selection ?? t.selected)).when(!active, e => e.hover(s => s.bg(t.hover)))
          .child(lanes(row, t, columns.track, active))
          .when(this.base === row.sha, e => e.child(div().flex_none().text_size(10.5).text_color(t.accent).child("Base")))
          .when(refs.length > 0, e => e.child(h_flex().max_w("32%").min_w(0).gap(4).items_center().overflow_hidden()
            .children(refs.map(ref => badge(ref, t)))
            .when(row.refs.length > refs.length, x => x.child(div().flex_none().text_size(10.5).text_color(t.muted).child("+" + (row.refs.length - refs.length))))))
          .child(ellipsis(row.subject).flex_1().when(active, e => e.font_medium()))
          .when(columns.author > 0, e => e.child(ellipsis(row.author).w(columns.author).flex_none().text_size(12).text_color(t.muted)))
          .when(columns.date > 0, e => e.child(div().w(columns.date).flex_none().text_size(11.5).text_color(active ? t.muted : t.git_secondary ?? t.dim).child(row.day)))
          .when(columns.sha > 0, e => e.child(div().w(columns.sha).flex_none().font_family(t.mono).text_size(11.5)
            .text_color(active ? t.accent : t.muted).child(row.sha.slice(0, 8)))));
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
    const body = (columns.side ? h_flex() : v_flex()).flex_1().min_h(0).min_w(0).items_stretch();
    body.child(v_flex().flex_1().min_w(0).min_h(0).child(summary).child(div().flex_1().min_h(0).relative()
      .on_scroll_wheel((_e, cx) => this.nearEnd(cx))
      .child(list).child(Scrollbar.vertical("graph-list").viewport_from_layout().absolute().inset_0())));
    if (selected) body.child(this.inspector(t, viewer, button, columns.side));
    return graph.child(body);
  }

  // The same selected commit and file list survive changes of window size.
  inspector(t, viewer, button, side) {
    const selected = this.selected, files = this.files;
    const choosing = this.base === selected.sha, compare = this.base && !choosing;
    const multiple = !this.base && selected.parents.length > 1;
    const compact = !side && viewer.width() < 510;
    const copy = button("copy", this.copied === selected.sha ? "Copied" : selected.sha.slice(0, 8),
      icon("copy"), "Copy SHA · " + selected.sha);
    const actions = h_flex().items_center().gap(4).flex_none()
      .when(multiple, e => e.child(button("parent", "Parent " + (this.parent + 1) + "/" + selected.parents.length,
        null, "Compare to the next merge parent")))
      .child(button("base", this.base ? "Clear base" : "Set base", null, "Choose two commits to compare", !!this.base))
      .when(!choosing, e => e.child(button("open", compare ? "Compare" : "Open Diff",
        compact || multiple ? null : chrome("git-compare"), "Open these changes (Enter)", true)));
    const title = ellipsis(selected.subject).id("graph-subject").tooltip(selected.subject).font_semibold().flex_1();
    const meta = h_flex().min_w(0).gap(6).items_center().text_size(11.5).text_color(t.muted)
      .child(ellipsis(selected.author).flex_1())
      .child(div().flex_none().text_color(t.git_secondary ?? t.dim).child(selected.day))
      .child(copy);
    const details = v_flex().flex_none().min_w(0).px(12).py(7).gap(4).border_t(1).border_color(t.border)
      .child(h_flex().gap(6).items_center().child(title).when(!side && !compact, e => e.child(actions)))
      .child(meta)
      .when(Boolean((side || !compact) && selected.refs.length), e => e.child(h_flex().id("graph-refs").gap(4).min_w(0).overflow_hidden()
        .tooltip(selected.refs.map(r => r.name).join(" · "))
        .children(selected.refs.slice(0, 2).map(r => badge(r, t)))
        .when(selected.refs.length > 2, x => x.child(div().flex_none().text_size(11).text_color(t.dim).child("+" + (selected.refs.length - 2))))))
      .when(Boolean(side || compact), e => e.child(actions));
    const box = v_flex().flex_none().min_h(0).min_w(0).bg(t.chrome);
    if (side) {
      box.id("graph-details-right").w(side).border_l(1).border_color(t.border);
      box.child(h_flex().h(27).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border)
        .text_size(11.5).text_color(t.muted).child(div().font_semibold().text_size(12).child(compare ? "Compared files" : "Changed files"))
        .when(Boolean(files && !choosing), e => e.child(div().text_color(t.git_secondary ?? t.dim).child(String(files.length)))));
    } else box.id("graph-details-bottom").child(details);
    if (choosing || !files?.length) {
      box.child(div().px(12).py(10).text_color(this.problem ? t.ansi1 : t.muted).text_size(12)
        .child(choosing ? "Choose another commit to compare" : this.problem || (files ? "No file changes" : "Reading changes…")));
    } else {
      const fileRows = v_virtual_list("graph-files", files.length, FILE_ROW, i => String(i), range =>
        files.slice(range.start, range.end).map(file => h_flex().id("graph-file-" + file.path)
          .w_full().min_w(0).h(FILE_ROW).items_center().gap(6).px(12).cursor_pointer().tooltip(file.path)
          .hover(s => s.bg(t.hover)).child(viewer.fileGlyph(t, file.path))
          .child(fileLabel(t, file.path)).child(viewer.counts(t, file))))
        .track_scroll(this.filesScroll).size_full().on_item_click((key, cx) => {
          if (this.files !== files) return;
          viewer.handle.focus();
          viewer.take({ ...this.repo, source: this.source(), path: files[Number(key)].path }, cx);
          cx.notify();
        });
      const limit = side ? Math.min(viewer.height() - 192, viewer.height() * 0.60) : Math.min(130, viewer.height() * 0.24);
      const height = Math.max(FILE_ROW, Math.min(Math.floor(limit), FILE_ROW * files.length));
      box.child(div().relative().min_h(0).h(height).flex_none()
        .child(fileRows).child(Scrollbar.vertical("graph-files").viewport_from_layout().absolute().inset_0()));
    }
    if (side) box.child(details);
    return box;
  }
}
