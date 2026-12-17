import { div, image } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { closeOverlay, openOverlay, shared, setShared, spaces } from "herdr";
import { general, icons, labels, iconPath, matches, validIcon } from "./catalog.js";
import { icon } from "./card.js";

const allEmoji = [...labels, ...general];

export function customMark(value, size) {
  const path = iconPath(value);
  if (path) return image(path).size(size).flex_none();
  // Windows can draw a separate missing glyph for the combining keycap.
  // Keep the real emoji in storage and draw a single tile at either size.
  const key = /^([0-9#*])\uFE0F?\u20E3$/u.exec(value);
  if (key) return h_flex().size(size - 2).flex_none().items_center().justify_center()
    .rounded(4).bg("#4776AD").text_color("#FFFFFF").font_semibold().text_size(Math.round(size * 0.66)).child(key[1]);
  return h_flex().size(size).flex_none().items_center().justify_center().text_size(size - 2).child(value);
}

export function openIcons(project) {
  openOverlay({ mod: "loopy-projects", kind: "dialog", width: 340, height: 388, props: { iconPicker: project } });
}

export class IconPicker {
  constructor({ iconPicker, overlay }) {
    this.project = iconPicker;
    this.overlay = overlay;
    const saved = shared(iconPicker.key);
    this.current = validIcon(saved) ? saved : null;
    this.showEmoji = Boolean(this.current && !iconPath(this.current));
    this.general = this.showEmoji && general.some(row => row.items.some(item => item.value === this.current));
    this.input = InputState.new({ placeholder: "Search" });
    this.input.on("change", (_e, cx) => { this.filter(); cx.notify(); });
    this.input.on("submit", () => {
      if (this.query && this.rows.length) this.choose(this.rows[0].items[0].value);
    });
    this.input.focus();
    this.filter();
  }

  filter() {
    this.query = this.input.value().trim();
    const emoji = this.query ? allEmoji : this.general ? general : labels;
    this.rows = matches(this.showEmoji ? emoji : icons, this.query);
  }

  choose(value) {
    const { id, key } = this.project;
    if (spaces().some(s => s.id === id) && (value === null || validIcon(value))) setShared(key, value);
    closeOverlay(this.overlay);
  }

  tab(t, label, field, value) {
    const selected = this[field] === value;
    return h_flex().id("tab-" + label).h(25).flex_1().rounded(5).items_center().justify_center()
      .cursor_pointer().text_color(selected ? t.foreground : t.muted)
      .when(selected, el => el.bg(t.list_selection ?? t.selected).font_semibold())
      .when(!selected, el => el.hover(s => s.bg(t.hover)))
      .on_click((_e, cx) => {
        this[field] = value;
        this.filter();
        this.input.focus();
        cx.notify();
      }).child(label);
  }

  cell(t, { value, label }) {
    return h_flex().id("choice-" + value).size(36).items_center().justify_center().rounded(6)
      .cursor_pointer().tooltip(label)
      .when(value === this.current, el => el.bg(t.list_selection ?? t.selected).border_1().border_color(t.accent))
      .hover(s => s.bg(t.hover)).on_click(() => this.choose(value))
      .child(customMark(value, 23));
  }

  render(t) {
    const rows = this.rows.map(group => h_flex().w_full().h(36).flex_none().items_center().gap(3)
      .children(group.items.map(item => this.cell(t, item))));
    return v_flex().size_full().min_h(0).p(14).gap(8).text_size(12.5).text_color(t.foreground).bg(t.popover)
      .child(h_flex().items_center().gap(8).h(20).flex_none()
        .when(Boolean(this.current), el => el.child(customMark(this.current, 19)))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(this.project.name)))
      .child(h_flex().h(29).flex_none().bg(t.background).rounded(7).p(2).gap(2)
        .child(this.tab(t, "Icons", "showEmoji", false)).child(this.tab(t, "Emoji", "showEmoji", true)))
      .child(h_flex().h(30).flex_none().px(8).gap(7).items_center().rounded(6).bg(t.background)
        .border_1().border_color(t.input).child(icon("search", 13).text_color(t.dim))
        .child(Input.new(this.input).min_w(0).flex_1().text_color(t.foreground))
        .when(Boolean(this.query), el => el.child(h_flex().id("clear-query").size(20).items_center()
          .justify_center().cursor_pointer().rounded(4).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { this.input.set_value(""); this.filter(); this.input.focus(); cx.notify(); })
          .child(icon("x", 13).text_color(t.muted)))))
      .child(v_flex().id("icon-groups").flex_1().min_h(0).gap(1).items_center()
        .when(rows.length > 6, el => el.overflow_y_scrollbar().mode("hover"))
        .children(rows).when(!rows.length, el => el.justify_center().text_color(t.dim).child("No matches")))
      .child(h_flex().h(24).flex_none().items_center().gap(4).text_size(12).text_color(t.muted)
        .child(h_flex().id("reset-icon").h(24).px(6).items_center().rounded(5)
          .when(Boolean(this.current), el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => this.choose(null))).when(!this.current, el => el.opacity(0.5)).child("Reset"))
        .child(div().flex_1())
        .when(this.showEmoji && !this.query, el => el.child(h_flex().w(156).gap(3).items_center()
          .child(this.tab(t, "Labels", "general", false)).child(this.tab(t, "General", "general", true)))));
  }
}
