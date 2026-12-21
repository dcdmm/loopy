// Asks before entries are deleted for good (`askToDelete()`). Opened as a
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

// The same question for Shift+Delete, Shift-click and machines without a trash.
// Confirm only after checking the exact selection.
export function deleteQuestion(root, on, items) {
  const paths = items.map(i => i.path), one = paths.length === 1;
  const folders = items.some(i => i.dir);
  return {
    title: one ? `Delete “${ops.base(paths[0])}” permanently?` : `Delete ${paths.length} items permanently?`,
    detail: [
      one ? null : `${names(paths)}.`,
      folders ? (one && items[0].dir ? "The folder and everything in it are deleted." : "Folders are deleted with everything in them.") : null,
      "This can't be undone.",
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
      try {
        const request = dialog.confirm.request;
        // init and the start of a spawned task can precede the window.
        // Choose the native Windows or WSL verifier only once it is known.
        const deadline = Date.now() + 400;
        while (!request.on && !window()?.platform && Date.now() < deadline) {
          await cx.sleep(16);
          if (this.dialog !== dialog) return;
        }
        checked = await ops.prepareDelete(request);
      } catch (e) { error = String(e?.message ?? e); }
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
    // The selection is known when the dialog opens. Only permission to
    // confirm depends on stat. Bind Enter and clicks to this frame's check.
    const dialog = this.dialog, checked = this.checked;
    if (!dialog) return div();
    const t = theme(), c = dialog.confirm;
    const title = this.error ? "Can't delete selection" : c.title;
    // The destructive action keeps its color while the file check runs.
    const button = (id, label, onClick, danger = false) => {
      return h_flex().id(id).h(32).px(14).items_center().rounded(8)
        .border_1().border_color(danger ? t.ansi1 : t.input).bg(danger ? t.ansi1 : t.raised)
        .text_color(danger ? t.background : onClick ? t.foreground : t.muted).disabled(!onClick)
        .when(id === "no", el => el.hover(s => s.opacity(0.88)))
        .when(Boolean(onClick), el => el.cursor_pointer().on_click(onClick))
        .child(label);
    };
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
      .child(div().flex_1().min_h(0).text_color(t.muted).child(this.error || c.detail))
      .child(
        h_flex()
          .gap(8)
          .text_size(12)
          .child(button("no", "Cancel", () => this.cancel(dialog)))
          .child(div().flex_1())
          // A press on the disabled button must not carry over to the enabled one.
          .child(button(checked ? "yes" : "yes-disabled", c.button, checked ? () => this.yes(checked) : null, c.danger && !this.error)),
      );
  }
}
