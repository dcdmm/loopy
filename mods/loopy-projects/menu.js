// Adapted from Herdr's sheet-side/menus.js (Apache-2.0, see NOTICE).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, keys, openOverlay, run, setShared, shared, spaces, window } from "herdr";
import { checkout, markFill, PALETTE } from "./spaces.js";
import { icon } from "./card.js";
import { formatShortcut } from "./shortcut.js";
import { openIcons } from "./icons.js";

export const iconTarget = node => ({ id: node.space.id, name: node.space.name, key: node.iconKey });

export function openMenu(node) {
  openOverlay({ mod: "loopy-projects", kind: "popup", width: 216, height: 290,
    props: { projectMenu: iconTarget(node), cwd: node.place.cwd, machine: node.place.machine } });
}

export class ProjectMenu {
  constructor({ projectMenu, overlay, cwd, machine }, cx) {
    this.project = projectMenu;
    this.overlay = overlay;
    this.at = 0;
    this.colorAt = -1;
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (cwd) cx.spawn(async cx => {
      try {
        const repo = await checkout(cwd, machine);
        if (repo.top) { this.repo = repo; cx.notify(); }
      } catch { /* project settings still work while the machine is away */ }
    });
  }

  finish(action) {
    closeOverlay(this.overlay);
    if (spaces().some(s => s.id === this.project.id)) action();
  }

  chooseColor(token) {
    this.finish(() => setShared("space.colors", { ...shared("space.colors"), [this.project.id]: token }));
  }

  items() {
    const { id } = this.project;
    const command = (label, glyph, action) => ({
      label, glyph, hint: formatShortcut(keys().find(b => b.section === "global" &&
        (b.action === action || b.action === action + ":" + id))?.keys, window()?.platform === "macos"),
      click: () => this.finish(() => run(action, { id })),
    });
    const tree = (label, action) => ({ label, glyph: "git-branch", click: () => this.finish(() =>
      openOverlay({ mod: "worktree", kind: "dialog", width: action === "open" ? 560 : 440,
        height: action === "open" ? 480 : 260, props: { space: id, action } })) });
    return [
      command("Rename", "square-pen", "space.rename"),
      { label: "Change Icon…", glyph: "layers", click: () => this.finish(() => openIcons(this.project)) },
      { label: "Color", glyph: "circle-check", colors: true, click: () => { this.colors = !this.colors; this.colorAt = -1; } },
      ...(this.repo ? [tree("New worktree", "new"), tree("Open worktree", "open")] : []),
      ...(this.repo?.linked ? [tree("Remove worktree", "remove")] : []),
      command("Close", "x", "space.close"),
    ];
  }

  key(key, items, cx) {
    if (key === "escape") {
      if (!this.colors) return closeOverlay(this.overlay);
      this.colors = false; this.colorAt = -1;
    } else if (key === "up" || key === "down") {
      this.at = (this.at + (key === "down" ? 1 : -1) + items.length) % items.length;
      this.colorAt = -1;
    } else if (this.colors && (key === "left" || key === "right")) {
      const n = PALETTE.length;
      this.colorAt = (Math.max(key === "left" ? 0 : -1, this.colorAt) + (key === "right" ? 1 : -1) + n) % n;
    } else if (key === "enter") {
      if (this.colors && this.colorAt >= 0) this.chooseColor(PALETTE[this.colorAt][0]);
      else items[this.at].click();
    } else return;
    cx.stop_propagation(); cx.notify();
  }

  render(t) {
    const items = this.items(), selected = shared("space.colors")?.[this.project.id] ?? PALETTE[0][0];
    return v_flex().id("project-menu").track_focus(this.focus).w_full().p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => this.key(e.key, items, cx))
      .children(items.flatMap((item, i) => {
        const row = h_flex().id("item-" + i).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.at, el => el.bg(t.selected))
          .hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => { this.at = i; item.click(); cx.notify(); })
          .child(icon(item.glyph, 14).text_color(t.muted)).child(div().flex_1().child(item.label))
          .when(Boolean(item.hint), el => el.child(div().text_size(11).text_color(t.dim).child(item.hint)))
          .when(item.colors, el => el.child(icon(this.colors ? "chevron-down" : "chevron-right", 11).text_color(t.dim)));
        if (i === items.length - 1) return [div().h(1).mx(7).my(4).bg(t.border), row];
        if (!item.colors || !this.colors) return [row];
        return [row, h_flex().h(33).px(6).gap(3).items_center().children(PALETTE.map(([token, name], j) =>
          h_flex().id(token).size(28).items_center().justify_center().rounded(5).tooltip(name).cursor_pointer()
            .when(j === this.colorAt, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
            .on_click(() => this.chooseColor(token))
            .child(h_flex().size(16).rounded(4).bg(markFill(t, token)).items_center().justify_center()
              .when(token === selected, el => el.child(icon("check", 11).text_color(t.chrome))))))];
      }));
  }
}
