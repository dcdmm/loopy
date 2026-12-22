import { div, svg } from "gpui-kit";
import { h_flex, v_flex, HoverCard, Textarea, TextareaState } from "gpui-base";
import { closeOverlay, openOverlay, shared, setShared } from "herdr";
import { states, titles } from "./tree.js";

export const icon = (name, size) => svg("mods/workspace-chrome/" + name + ".svg").size(size).flex_none();
const text = (value, color) => div().min_w(0).truncate().text_color(color).child(value);
const rule = t => div().w_full().h(1).bg(t.border);
const line = (t, title) => h_flex().w_full().h(21).gap(6).items_center()
  .child(div().w(72).flex_none().text_color(t.dim).child(title));

export function editNote(project) {
  openOverlay({ mod: "loopy-projects", kind: "dialog", width: 408, height: 234,
    props: { note: { key: project.noteKey, name: project.label } } });
}

export class Note {
  constructor({ note, overlay }) {
    this.note = note;
    this.overlay = overlay;
    this.input = TextareaState.new({ rows: 6, value: shared(note.key) || "", placeholder: "What should you remember about this project?" });
    this.input.on("submit", e => { if (e.secondary) this.save(); });
    this.input.focus();
  }

  save() {
    setShared(this.note.key, this.input.value().trim() || null);
    closeOverlay(this.overlay);
  }

  render(t) {
    const button = (id, label, action) => h_flex().id(id).h(26).px(10).rounded(5).items_center()
      .cursor_pointer().hover(s => s.bg(t.hover)).on_click(action).child(label);
    return v_flex().size_full().p(15).gap(12).text_size(13).text_color(t.foreground)
      .child(h_flex().gap(8).items_center().child(icon("square-pen", 15))
        .child(text("Project note", t.foreground).font_semibold().flex_none()).child(text(this.note.name, t.dim)))
      .child(Textarea.new(this.input).flex_1().min_h(60).px(9).py(7).bg(t.background).border_1().border_color(t.input).rounded(6))
      .child(h_flex().items_center().gap(6)
        .child(text("Ctrl + Enter", t.dim).text_size(11).flex_1())
        .child(button("cancel", "Cancel", () => closeOverlay(this.overlay)))
        .child(button("save", "Save", () => this.save()).bg(t.list_selection ?? t.selected).text_color(t.foreground)));
  }
}

function branchLine(t, p, info) {
  const g = info || p.repo;
  const branch = info?.branch || p.branch;
  return line(t, "Branch")
    .child(icon("git-branch", 13).text_color(t.muted))
    .child(text(branch || "—", t.foreground).flex_1().tooltip(branch || "No branch"))
    .when(g?.ahead != null, el => el.child(text("↑" + g.ahead, t.muted)).child(text("↓" + g.behind, t.muted)));
}

function changeLine(t, git) {
  return line(t, "Changes")
    .child(text(git === undefined ? "…" : !git ? "Unavailable" : git.files ? git.files + (git.files === 1 ? " file" : " files") : "Clean", t.foreground).flex_1())
    .when(git?.added != null && git.files > 0, el => el
      .child(text("+" + git.added, t.git_added ?? t.ansi2)).child(text("−" + git.removed, t.git_deleted ?? t.ansi1))
      .tooltip("Files include untracked files. Line counts compare tracked files with HEAD."));
}

function resourceLines(t, data) {
  const empty = data === undefined ? "…" : "Unavailable";
  const ports = data?.ports?.map(port => ":" + port).join("   ");
  const memory = data?.memory / 1048576;
  const ram = memory >= 1024 ? (memory / 1024).toFixed(1) + " GB" : Math.round(memory) + " MB";
  return v_flex().w_full().gap(2)
    .child(line(t, "Ports").child(text(ports === undefined ? empty : ports || "None", t.muted)
      .tooltip(ports || "Listening TCP ports of this project's processes")))
    .child(line(t, "Resources").child(text(data ? `CPU  ${data.cpu}%    RAM  ${ram}` : empty, t.muted))
      .tooltip("Sample of this project's terminal processes and their children"));
}

function agentSummary(t, counts) {
  const parts = states.filter(s => counts[s]);
  const remaining = counts.agents - states.reduce((sum, s) => sum + counts[s], 0);
  return v_flex().w_full().gap(2)
    .child(line(t, "Agents").child(text(String(counts.agents), t.foreground))
      .child(text("   Terminals  " + counts.shells, t.muted)))
    .when(parts.length > 0, el => el.child(h_flex().gap(10).items_center().flex_wrap()
      .children(parts.map(s => text(counts[s] + " " + (s === "blocked" ? "waiting" : titles[s].toLowerCase()), t[s] ?? t.muted)))
      .when(remaining > 0, row => row.child(text(remaining + " unknown", t.dim)))));
}

// HoverCard handles crossing from the row onto the card and clamps to the
// window. Its content is laid out only when open, so scrolling over a list
// never starts a Git diff or a process sample.
export function withCard(t, project, trigger, details, mark) {
  const p = project, remote = p.space.machine;
  const card = HoverCard.new("card-" + p.key).anchor("left_center").open_delay(450).close_delay(270);
  // Prepare the pointed row during the open delay. Keep the last visible
  // card intact while the pointer crosses the gap from its trigger.
  if (p.key !== details.pointed && p.key !== details.visible) {
    const prepare = cx => {
      if (details.pointed === p.key) return;
      details.pointed = p.key;
      cx.notify();
    };
    // Scrolling can bring a new trigger under a stationary pointer.
    const fallback = div().id("pending-" + p.key).size(1).on_size_change((_size, cx) => prepare(cx));
    return card.trigger(trigger.on_hover((over, cx) => { if (over) prepare(cx); })).content(fallback);
  }
  const data = details.entry(p), git = data?.git, path = p.folder || "~";
  const content = v_flex().id("details-" + p.key).w(316).p(14).gap(8)
    .rounded(9).border_1().border_color(t.border).bg(t.popover).text_size(12).text_color(t.foreground)
    .on_size_change((_size, cx) => {
      details.visible = p.key;
      details.load(p, cx);
    })
    .child(h_flex().w_full().gap(8).items_center()
      .child(mark ?? icon(p.repo?.linked ? "branch" : "folder", 16).text_color(t.accent))
      .child(text(p.label, t.foreground).font_semibold().text_size(14).flex_1())
      .when(Boolean(remote), el => el.child(text(remote, t.dim))))
    .child(text(path, t.muted).tooltip(path))
    .when(!git?.plain && Boolean(p.branch || git?.branch || !remote), el => el.child(rule(t))
      .child(v_flex().w_full().gap(2)
        .when(Boolean(p.branch || git?.branch), box => box.child(branchLine(t, p, git)))
        .when(!remote, box => box.child(changeLine(t, git)))))
    .child(rule(t)).child(agentSummary(t, p.counts))
    .when(!remote, el => el.child(resourceLines(t, data?.resources)))
    .child(rule(t))
    .child(h_flex().id("note-" + p.key).w_full().rounded(5).p(5).gap(8).items_center()
      .cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => editNote(p))
      .child(icon("square-pen", 13).text_color(t.dim))
      .child(div().flex_1().min_w(0).max_h(58).overflow_hidden().line_height("18px")
        .text_color(p.note ? t.foreground : t.muted).child(p.note || "Add note…")));
  return card.trigger(trigger).content(content);
}
