// Short-lived dialogs leave work to the source control view, which outlives the dialog.
import { div } from "gpui-kit";
import { InputState, Input, h_flex, v_flex } from "gpui-base";
import { openOverlay, closeOverlay, theme } from "herdr";
import { formError } from "./workflow.js";
import { request } from "./ops.js";

const forms = {
  clone: ["Clone Repository", ["url", "Repository URL or local path"], ["folder", "New folder name"]],
  "branch-rename": ["Rename Branch", ["name", "New branch name"]],
  "remote-add": ["Add Remote", ["name", "Name", "origin"], ["url", "Repository URL or local path"]],
  "remote-rename": ["Rename Remote", ["name", "New remote name"]],
  "worktree-add": ["Create Worktree", ["name", "New branch from HEAD"], ["folder", "Absolute path of new worktree"]],
  stash: ["Stash Changes", ["message", "Optional message"]],
};

export function promptFor(request) {
  const [title, ...fields] = forms[request.op];
  openOverlay({ mod: "git-diff", kind: "dialog", width: 480, height: 175 + fields.length * 62,
    props: { gitDialog: { title, fields, request } } });
}

export function confirm(title, detail, button, request) {
  openOverlay({ mod: "git-diff", kind: "dialog", width: 455, height: 210,
    props: { confirm: { title, detail, button, request } } });
}

export default class GitDialog {
  init(p, cx) {
    this.handle = cx.focus_handle();
    this.data = p.gitDialog;
    this.overlay = p.overlay;
    this.inputs = this.data.fields.map(([key, label, initial], i) => {
      const field = InputState.new({ value: initial ?? "", placeholder: label });
      field.on("change", (_e, cx) => cx.notify());
      field.on("submit", () => this.inputs[i + 1] ? this.inputs[i + 1].field.focus() : this.submit());
      return { key, label, field };
    });
    this.inputs[0].field.focus();
  }
  values() {
    const r = { ...this.data.request };
    for (const { key, field } of this.inputs) r[key] = field.value().trim();
    return r;
  }
  submit() {
    const values = this.values();
    if (this.done || formError(values)) return;
    this.done = true;
    closeOverlay(this.overlay);
    request(values);
  }
  render() {
    const t = theme(), error = formError(this.values()), r = this.data.request;
    return v_flex().id("git-form").track_focus(this.handle).size_full().bg(t.popover).text_color(t.foreground).p(18).gap(9)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(this.overlay); cx.stop_propagation(); } })
      .child(div().text_size(15).font_semibold().child(this.data.title))
      .child(div().truncate().text_size(11.5).text_color(t.muted).child(r.branch ?? r.remote ?? r.root ?? ""))
      .children(this.inputs.map(({ label, field }) => v_flex().gap(4).child(div().text_size(12).child(label))
        .child(Input.new(field).h(32).px(9).rounded(5).bg(t.background).border_1().border_color(t.input).text_size(13))))
      .child(div().text_size(11.5).text_color(t.blocked).child(error ?? "")).child(div().flex_1())
      .child(h_flex().gap(8).justify_end().children(["Cancel", this.data.title].map((title, i) =>
        h_flex().id("form-" + i).items_center().px(12).h(30).rounded(5).text_size(12)
          .bg(i ? t.solid : t.raised).text_color(i ? t.solid_foreground : t.foreground)
          .when(Boolean(i && error), el => el.opacity(0.5)).cursor_pointer()
          .on_click(() => i ? this.submit() : closeOverlay(this.overlay)).child(title))));
  }
}
