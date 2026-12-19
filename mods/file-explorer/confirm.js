// Asks before entries are deleted for good, where there is no Trash (`askToDelete()`). Opened as a
// dialog with props { confirm: { title, detail, button, request, danger } }: Enter confirms
// (leaves `request` for the panel, see ops.js), Esc cancels. `danger`: the button is red.
// Drawn like Herdr's own confirm, which can only run an app command.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, window } from "herdr";
import * as ops from "./ops.js";
import { names } from "./selection.js";
import { formatShortcut } from "./shortcut.js";

const MOD = "file-explorer";

// The question before a permanent delete of `items` ({ path, dir }, under `root`): from the menu
// and from the delete key, where `ops.canTrash()` says there is no Trash. Nothing is deleted
// until the person says yes, and nothing can be put back after.
export function deleteQuestion(root, on, items) {
  const paths = items.map(i => i.path), one = paths.length === 1;
  const folders = items.some(i => i.dir);
  return {
    title: one ? `Delete “${ops.base(paths[0])}” permanently?` : `Delete ${paths.length} items permanently?`,
    detail: [
      one ? null : `${names(paths)}.`,
      folders ? (one && items[0].dir ? "The folder and everything in it are deleted." : "Folders are deleted with everything in them.") : null,
      "There is no Trash here: this can't be undone.",
    ].filter(Boolean).join(" "),
    button: "Delete Permanently",
    danger: true,
    request: { op: "delete", root, on, paths, dirs: items.map(i => Boolean(i.dir)) },
  };
}

export function askToDelete(root, on, items) {
  if (!items.length) return;
  openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 196, props: { confirm: deleteQuestion(root, on, items) } });
}

export default class Confirm {
  init(cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    const dialog = this.dialog = props();
    this.checked = this.error = null;
    cx.spawn(async cx => {
      let checked, error;
      try { checked = await ops.prepareDelete(dialog.confirm.request); }
      catch (e) { error = String(e?.message ?? e); }
      if (this.dialog !== dialog) return;
      this.checked = checked;
      this.error = error;
      cx.notify();
    });
  }

  cancel(dialog) {
    if (!dialog || this.dialog !== dialog) return;
    this.dialog = this.checked = null;
    closeOverlay(dialog.overlay);
  }

  yes(request = this.checked) {
    if (!request || request !== this.checked) return;
    this.cancel(this.dialog);
    ops.request(request);
  }

  render() {
    const t = theme();
    // Bind each frame's handlers to the selection actually shown in that frame.
    // An Enter event from "Checking…" cannot approve a check that just finished.
    const dialog = this.dialog, checked = this.checked;
    const c = checked ? dialog.confirm : null;
    const title = c ? c.title : this.error ? "Can't delete selection" : "Checking selection…";
    const button = (id, label, bg, fg, onClick) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(id === "no" ? t.input : bg).bg(bg).text_color(fg)
        .cursor_pointer().hover(s => s.opacity(0.88)).on_click(onClick).child(label);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // Not the Enter that chose this in the menu, still held down.
        if (e.key === "enter") { if (checked && !e.is_held) this.yes(checked); }
        else if (e.key === "escape") this.cancel(dialog);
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
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(title)).child(div().flex_none().text_size(11).text_color(t.dim).child(formatShortcut("escape", window()?.platform === "macos"))))
      .child(div().flex_1().min_h(0).text_color(t.muted).child(this.error || c?.detail || ""))
      .child(
        h_flex()
          .gap(8)
          .text_size(12)
          // Keep Cancel fixed so Delete never appears under a pointer aimed at Cancel.
          .child(button("no", "Cancel", t.raised, t.foreground, () => this.cancel(dialog)))
          .child(div().flex_1())
          .when(Boolean(c), row => row.child(button("yes", c.button, t.ansi1, t.background, () => this.yes(checked)))),
      );
  }
}
