import { div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, NumberInput, Scrollbar, v_virtual_list } from "gpui-base";

const fields = [
  ["retentionDays", "Keep for (days)", 3650],
  ["maxSizeGB", "Size limit (GB)", 1024],
  ["intervalDays", "Check every (days)", 365],
];

function valueOf(state, max) {
  const text = state.value().trim();
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  return value >= 1 && value <= max ? value : null;
}

function size(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return `${Number(bytes.toFixed(1))} ${units[unit]}`;
}

function deletedAt(seconds) {
  const d = new Date(seconds * 1000), pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function button(t, id, label, action, danger = false) {
  return h_flex().id("trash-" + id).h(27).px(8).rounded(5).flex_none().items_center().justify_center()
    .text_size(12).bg(danger ? t.ansi1 : t.raised).text_color(danger ? t.background : action ? t.foreground : t.dim)
    .disabled(!action).when(Boolean(action), el => el.cursor_pointer().hover(st => st.opacity(0.82))
      .on_click((_e, cx) => action(cx))).child(label);
}

// Only the policy is a draft. Restore and Empty operate on a specific listing
// immediately, so no old click can act on a newer page or a refreshed trash.
export class TrashPanel {
  constructor(owner) {
    this.owner = owner;
    this.inputs = {};
    for (const [key, , max] of fields) {
      const input = this.inputs[key] = InputState.new({ value: String(owner.policy[key]) });
      input.set_step(1);
      input.set_min(1);
      input.set_max(max);
      input.on("change", (_e, cx) => {
        if (this.closed) return;
        const value = valueOf(input, max);
        if (value === null) return cx.notify();
        owner.setPolicy(key, value, cx);
      });
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const input of Object.values(this.inputs)) input.release();
  }

  invalid() {
    for (const [key, label, max] of fields) {
      if (valueOf(this.inputs[key], max) === null) return `${label} requires a whole number from 1 to ${max}.`;
    }
    return null;
  }

  validate() {
    const message = this.invalid();
    if (message) throw Error(message);
    // A native step or programmatic edit may precede the change callback.
    // Read the live controls when switching sections and when saving.
    const policy = { ...this.owner.policy };
    for (const [key, , max] of fields) policy[key] = valueOf(this.inputs[key], max);
    return policy;
  }

  field(t, key, label, max) {
    const input = this.inputs[key], invalid = valueOf(input, max) === null;
    const step = name => h_flex().size(24).rounded(4).items_center().justify_center().cursor_pointer()
      .hover(s => s.bg(t.hover)).child(svg("mods/workspace-chrome/" + name + ".svg").size(13).text_color(t.muted));
    return v_flex().flex_1().min_w(0).gap(5)
      .child(div().text_size(12).text_color(invalid ? t.blocked : t.muted).child(label))
      .child(NumberInput.new(input).id("trash-" + key).w_full().h(30).px(3).gap(6).rounded(6)
        .bg(t.background).border_1().border_color(invalid ? t.blocked : t.input)
        .decrement_button(step("minus")).increment_button(step("plus")));
  }

  row(t, item) {
    const path = item.path.replace(/[\r\n\t]/g, c => JSON.stringify(c).slice(1, -1));
    const slash = path.lastIndexOf("/");
    return h_flex().w_full().h(42).items_center().px(9).gap(9).rounded(5).cursor_pointer().tooltip(path)
      .when(item === this.selected, el => el.bg(t.selected))
      .when(item !== this.selected, el => el.hover(s => s.bg(t.hover)))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().child(path.slice(slash + 1)))
        .child(div().truncate().text_size(11.5).text_color(t.muted).child(path.slice(0, slash) || "/")))
      .child(div().flex_none().text_size(12).text_color(t.muted).child(size(item.size)))
      .child(div().flex_none().text_size(12).text_color(t.muted).child(deletedAt(item.deletedAt)));
  }

  contents(t) {
    const owner = this.owner, listing = owner.trashListing;
    const empty = text => h_flex().flex_1().items_center().justify_center().text_color(t.muted).child(text);
    if (!owner.trashAvailable) return empty("Switch to WSL to manage trashed files.");
    if (owner.trashLoading) return empty("Loading…");
    const current = () => !this.closed && owner.trashAvailable && !owner.trashLoading && owner.trashListing === listing;
    const items = listing?.items ?? [], count = listing?.totalCount ?? items.length;
    const total = count + (count === 1 ? " item" : " items");
    if (listing && this.confirm === listing) {
      return v_flex().flex_1().min_h(0).items_center().justify_center().gap(9)
        .child(div().font_semibold().child(`Permanently delete ${total} from Loopy's WSL trash?`))
        .child(div().text_size(12).text_color(t.muted).child(listing.pages > 1
          ? "This includes all pages and cannot be undone." : "This cannot be undone."))
        .child(h_flex().gap(8)
          .child(button(t, "cancel-empty", "Keep files", cx => { this.confirm = null; cx.notify(); }))
          .child(button(t, "confirm-empty", "Delete permanently", cx => {
            if (!current() || this.confirm !== listing) return;
            this.confirm = null;
            owner.emptyTrash(cx);
          }, true)));
    }
    const selected = items.includes(this.selected) ? this.selected : null;
    const refresh = (cx, page) => {
      if (!current()) return;
      this.selected = this.confirm = null;
      owner.refreshTrash(cx, page);
    };
    const icon = path => svg(path).size(14);
    return v_flex().flex_1().min_h(0).gap(6)
      .child(h_flex().flex_none().h(28).items_center().gap(6)
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted)
          .child(listing ? `${total} · ${size(listing.totalBytes)}` : "Loopy trash"))
        .when(listing?.pages > 1, el => el
          .child(button(t, "previous", icon("mods/workspace-chrome/chevron-left.svg"),
            listing.page > 1 && (cx => refresh(cx, listing.page - 1))).tooltip("Previous page"))
          .child(div().text_size(12).child(`${listing.page} / ${listing.pages}`))
          .child(button(t, "next", icon("mods/workspace-chrome/chevron-right.svg"),
            listing.page < listing.pages && (cx => refresh(cx, listing.page + 1))).tooltip("Next page")))
        .child(button(t, "refresh", icon("frame/settings/refresh.svg"), cx => refresh(cx)).tooltip("Refresh"))
        .child(button(t, "restore", "Restore", selected && (cx => {
          if (current() && this.selected === selected && this.confirm !== listing) owner.restoreItem(selected, cx);
        })).tooltip(selected ? "Restore to " + selected.path : "Select a file or folder to restore"))
        .child(button(t, "empty", "Empty…", count > 0 && (cx => {
          if (current()) { this.confirm = listing; cx.notify(); }
        }))))
      .child(div().flex_1().min_h(0).rounded(7).border_1().border_color(t.border).p(4).flex()
        .child(items.length ? div().relative().flex_1()
          .child(div().absolute().inset_0().child(v_virtual_list("trash-items", items.length, 42,
            i => items[i].ticket, range => items.slice(range.start, range.end).map(item => this.row(t, item)))
            .size_full().on_item_click((ticket, cx) => {
              if (!current() || this.confirm === listing) return;
              this.selected = items.find(item => item.ticket === ticket);
              cx.notify();
            })))
          .child(Scrollbar.vertical("trash-items").viewport_from_layout().absolute().inset_0())
          : empty(listing ? "Loopy trash is empty" : "No items loaded")))
      .when(Boolean(owner.trashMessage), el => el.child(div().truncate().text_size(12).text_color(t.muted)
        .tooltip(owner.trashMessage).child(owner.trashMessage)));
  }

  render(t) {
    const owner = this.owner, enabled = owner.policy.autoClean;
    return v_flex().flex_1().min_h(0).gap(12)
      .child(h_flex().id("trash-autoClean").items_center().gap(9).h(24).flex_none().cursor_pointer()
        .tooltip("When off, Loopy keeps files until you restore them or empty the trash.")
        .on_click((_e, cx) => owner.setPolicy("autoClean", !enabled, cx))
        .child(h_flex().rounded_full().items_center().w(32).h(18).px(2).bg(enabled ? t.accent : t.input)
          .when(enabled, el => el.justify_end()).child(div().size(14).rounded_full().bg(enabled ? t.accent_foreground : t.foreground)))
        .child("Automatic cleanup"))
      .child(h_flex().flex_none().gap(12).children(fields.map(args => this.field(t, ...args))))
      .child(div().h(1).flex_none().bg(t.border))
      .child(this.contents(t));
  }
}
