// Loopy agent usage. A single live instance owns the strip and its popovers.
import { View, div, image, svg } from "gpui-kit";
import { Popover, h_flex, v_flex } from "gpui-base";
import { checking, nextCommand, settings, theme, window as app } from "herdr";
import { checkQuotaOnce, environment } from "./reader.js";
import { providers, cooldown, nowSeconds, timeAt, snapshot, windows, brief, lowestRemaining, message } from "./stats.js";

const icon = (t, p, size) => (p.id === "gemini" ? svg("icons/gemini.svg").text_color(t.accent)
  : image(`icons/${p.id}.svg`)).size(size).flex_none();
const label = (text, color, size = 12) => div().text_size(size).text_color(color).child(text);

function meter(t, row, width, height) {
  return div().w(width).h(height).flex_none().rounded(height).bg(t.border)
    .when(row?.value > 0, e => e.child(div().rounded(height).h_full().bg(t[row.tone])
      .w(Math.max(height, width * row.value / 100))));
}

function choice(t, id, title, on, click) {
  return h_flex().id(id).flex_none().h(23).px(8).items_center().rounded(5).cursor_pointer()
    .text_color(on ? t.foreground : t.muted).text_size(11.5)
    .when(on, e => e.bg(t.selected)).when(!on, e => e.hover(s => s.bg(t.hover)))
    .on_click((_e, cx) => { click(cx); cx.notify(); }).child(title);
}

export default class Usage extends View {
  init(_props, cx) {
    this.width = 960;
    this.env = environment();
    this.open = null;
    this.items = Object.fromEntries(providers.map(p => [p.id, {}]));
    if (checking()) return;
    for (const { id } of providers) {
      const item = this.items[id];
      item.key = `quota.v1:${this.env}:${id}`;
      try {
        item.report = snapshot(JSON.parse(localStorage.getItem(item.key) ?? "null"));
      } catch { item.report = null; }
    }
    // Redraw countdowns and expiring confirmations. No client runs on a timer.
    cx.timer.every(15000, cx => {
      if (app()?.visible === false) return;
      if (this.open || providers.some(p => this.items[p.id].report)) cx.notify();
    });
    cx.spawn(async cx => {
      for (;;) {
        if (await nextCommand() === "show") this.show(this.open ?? "codex", cx);
      }
    });
  }

  show(id, cx) {
    this.pending = null;
    this.open = id;
    cx.notify();
  }

  // Confirmation is short-lived, scoped to this popover and consumed before any async work.
  confirmOnce(id, cx) {
    const pending = this.pending, item = this.items[id];
    this.pending = null;
    if (checking() || !item || this.open !== id || pending?.id !== id || Date.now() >= pending.until) return;
    if (item.loading || Date.now() < item.nextCheck) return;
    item.nextCheck = Date.now() + cooldown;
    item.loading = true;
    cx.spawn(async cx => {
      const report = await checkQuotaOnce(id, this);
      // Resume in the owning view before accessing Herdr's per-mod storage.
      await cx.sleep(0);
      item.error = report.error;
      const latest = snapshot(report);
      if (latest || item.error === "signed-out" || item.error === "unavailable") {
        item.report = latest;
        try {
          if (latest) localStorage.setItem(item.key, JSON.stringify(latest));
          else localStorage.removeItem(item.key);
          item.storageError = false;
        } catch { item.storageError = true; }
      }
      item.loading = false;
      cx.notify();
    });
    cx.notify();
  }

  onlineControls(t, p, item) {
    const row = h_flex().w_full().h(24).items_center().gap(8);
    if (this.pending?.id === p.id && this.pending.until > Date.now()) {
      return row
        .child(choice(t, "usage-once", "Check once", true, cx => this.confirmOnce(p.id, cx)))
        .child(label(`Use current network for ${p.name}?`, t.blocked, 11.5).flex_1().truncate())
        .child(choice(t, "usage-cancel", "Cancel", false, () => { this.pending = null; }));
    }
    const at = item.report?.at;
    const wait = Date.now() < item.nextCheck;
    const status = item.loading ? "Checking…" : item.storageError ? "Could not update local cache"
      : item.error ? message(item.error, p.cli) + (at ? " · " + timeAt(at, true) : "")
      : at ? "Last checked " + timeAt(at, true) : "Manual checks only";
    return row
      .child(label(status, item.error || item.storageError ? t.ansi3 : t.muted, 11.5).flex_1().truncate())
      .when(!item.loading && !wait, el => el.child(choice(t, "usage-online", "Check online", true, () => {
        this.pending = { id: p.id, until: Date.now() + 30000 };
      })))
      .when(!item.loading && wait, el => el.child(label("Please wait…", t.dim, 11)));
  }

  trigger(t, p, rows) {
    const item = this.items[p.id];
    const short = brief(rows).filter(row => row.value != null), lowest = lowestRemaining(short);
    const small = this.width < 740, tiny = this.width < 515;
    const shown = tiny && lowest ? [lowest] : short;
    const hint = [p.name, item.report ? "Last checked " + timeAt(item.report.at, true) : "",
      ...short.map(row => row.label + "  " + row.text + "  ·  " + row.resetIn),
      item.loading ? "Checking…" : item.error ? message(item.error, p.cli) : "Click for quota details"].filter(Boolean).join("\n");
    return h_flex().id("usage-" + p.id).h(24).flex_none().px(tiny ? 4 : 8).gap(small ? 4 : 7).items_center()
      .rounded(5).cursor_pointer().tooltip(hint).accessibility_label(hint)
      .when(this.open === p.id, e => e.bg(t.hover)).hover(s => s.bg(t.hover))
      .child(icon(t, p, 14))
      .when(Boolean(lowest) && this.width >= 900, e => e.child(meter(t, lowest, 42, 4)))
      .when(Boolean(item.loading), e => e.child(label("…", t.dim)))
      .when(!item.loading && Boolean(item.error), e => e.child(label("!", t.ansi3)))
      .children(shown.map(row => h_flex().flex_none().items_center().gap(3)
        .when(!tiny, e => e.child(label(row.label, t.dim, 11)))
        .child(label(row.text, t[row.tone], 12).font_medium())))
      .when(Boolean(lowest?.reset) && this.width >= 1100,
        e => e.child(label("↻ " + lowest.resetIn, t.dim, 11)));
  }

  limitRow(t, row, i) {
    const title = { "5h": "5 hours", "7d": "Weekly" }[row.label] ?? row.label;
    const tip = row.reset ? "Resets " + timeAt(row.reset, true) + " local time" : "No reset time reported";
    return h_flex().id("quota-row-" + i).h(27).w_full().gap(8).items_center().tooltip(tip)
      .child(label((row.group ? row.group + " · " : "") + title, t.muted, 11.5).truncate().w(135))
      .child(meter(t, row, 108, 6))
      .child(label(row.text, t[row.tone], 12).w(39).text_right().font_medium())
      .child(label(row.resetIn, t.dim, 11).flex_1().truncate().text_right());
  }

  panel(t, p, rows) {
    const item = this.items[p.id];
    return v_flex().id("usage-detail-" + p.id).w(458).p(16).gap(11).bg(t.popover)
      .rounded(8).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(12)
      .child(h_flex().w_full().items_center().gap(8)
        .child(icon(t, p, 18)).child(label(p.name, t.foreground, 15).font_semibold())
        .when(p.id === "gemini", el => el.child(label("Antigravity", t.muted, 11)))
        .child(div().flex_1())
        .when(!rows.length, el => el.child(label(this.env, t.dim, 11).truncate()))
        .child(choice(t, "usage-close", "×", false, cx => this.show(null, cx))))
      .when(Boolean(rows.length), el => el.child(v_flex().w_full().children(rows.map((row, i) => this.limitRow(t, row, i)))))
      .child(this.onlineControls(t, p, item));
  }

  render() {
    const t = theme(), now = nowSeconds();
    return h_flex().id("usage-strip").size_full().min_w(0).px(8).gap(this.width >= 740 ? 6 : 1)
      .border_t(1).border_color(t.border).bg(t.chrome).items_center().text_size(12).text_color(t.foreground)
      .on_size_change((size, cx) => {
        const width = Math.floor(size.width / (settings().zoom || 1));
        if (width !== this.width) { this.width = width; cx.notify(); }
      })
      .children(providers.map((p, i) => {
        const rows = windows(this.items[p.id].report, now);
        const active = this.open === p.id;
        return h_flex().items_center().gap(4).flex_none()
          .when(i > 0 && this.width >= 740, el => el.child(div().w(1).h(13).bg(t.border)))
          .child(Popover.new("usage-pop-" + p.id).anchor("bottom_left").open(active)
            .on_open_change((on, cx) => { if (on || this.open === p.id) this.show(on ? p.id : null, cx); })
            .trigger(this.trigger(t, p, rows))
            .content(active ? this.panel(t, p, rows) : div()));
      }));
  }
}
