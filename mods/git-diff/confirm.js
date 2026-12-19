// Asks before something is deleted or discarded. Opened as a dialog with props { confirm: { title, detail,
// button, request } }: Enter confirms (leaves `request` for the panel, see ops.js), Esc cancels.
// Drawn like Herdr's own confirm, which can only run an app command.

import { div, svg } from "gpui-kit";
import { Checkbox, Scrollbar, v_flex, h_flex, v_virtual_list } from "gpui-base";
import { props, closeOverlay, theme } from "herdr";
import * as ops from "./ops.js";

export default class Confirm {
  init(cx) {
    this.checked = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  yes() {
    const p = props();
    const c = p.confirm;
    if ((c.untrackedOnly || c.request.removal?.ignored.length) && !this.checked) return;
    closeOverlay(p.overlay);
    ops.request(c.request.op === "discard-all" ? { ...c.request, includeUntracked: this.checked } : c.request);
  }

  render() {
    const t = theme();
    const p = props() ?? {}, c = p.confirm ?? {};
    const discardAll = c.request?.op === "discard-all";
    const removal = c.request?.removal;
    const ignored = removal?.ignored.length > 0;
    const forceDelete = c.request?.op === "branch-delete" && c.request.force === true;
    const blocked = (c.untrackedOnly || ignored) && !this.checked;
    const button = (id, label, bg, fg, onClick, disabled = false) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(id === "no" ? t.input : bg).bg(bg).text_color(fg)
        .disabled(disabled).when(disabled, (el) => el.opacity(0.5))
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88))).on_click(onClick).child(label);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // Not the Enter that chose this in the menu, still held down.
        if (e.key === "enter") { if (!e.is_held) this.yes(); }
        else if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground)
        .when(c.request?.op === "branch-delete", (el) => el.id("branch-title").tooltip(c.request.name))
        .child(c.title ?? "Are you sure?")).child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().when(!ignored, e => e.flex_1().min_h(0)).text_color(ignored ? t.ansi1 : t.muted).child(c.detail ?? ""))
      .when(ignored, el => el
        .child(div().id("worktree-folder").truncate().tooltip(removal.folder).text_color(t.muted).child(removal.folder))
        .child(div().flex_1().min_h(0).relative()
          .child(v_virtual_list("ignored-files", removal.ignored.length, 20, i => String(i), range =>
            removal.ignored.slice(range.start, range.end).map((path, i) => {
              const label = /[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path;
              return div().id("ignored-" + (range.start + i)).h(20).pr(10).truncate().tooltip(label).text_color(t.foreground).child(label);
            })).size_full())
          .child(Scrollbar.vertical("ignored-files").viewport_from_layout().absolute().inset_0())))
      .when(discardAll || ignored, (el) => el.child(
        Checkbox.new(ignored ? "delete-ignored" : "include-untracked").checked(this.checked).flex_none()
          .h(26).px(4).justify_center().rounded(5).text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_change((checked, cx) => { this.checked = checked; cx.notify(); })
          .child(h_flex().gap(8).items_center()
            .child(h_flex().size(16).flex_none().items_center().justify_center().rounded(4).border_1()
              .border_color(this.checked ? t.accent : t.input)
              .when(this.checked, (box) => box.bg(t.accent).text_color(t.accent_foreground)
                .child(svg("mods/workspace-chrome/check.svg").size(12))))
            .child(ignored ? "Delete these ignored files and folders" : "Also remove untracked files")),
      ))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .text_size(12)
          .child(button("no", "Cancel", t.raised, t.foreground, () => closeOverlay(p.overlay)))
          .child(button("yes", c.button ?? "Confirm", forceDelete ? t.raised : t.solid, forceDelete ? t.ansi1 : t.solid_foreground,
            (e) => { if (!forceDelete || !(e.click_count > 1)) this.yes(); }, Boolean(blocked))),
      );
  }
}
