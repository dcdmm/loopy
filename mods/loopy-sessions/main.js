// Local history only. Do not start a reader until the Sessions stack child is visible.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { checking, theme } from "herdr";
import { agents, identities, launch, liveRows, localTerminals, location, read, reference } from "./reader.js";

const icon = (name, size = 14) => svg("mods/workspace-chrome/" + name + ".svg").size(size).flex_none();
const logo = (agent, t) => {
  const path = "icons/" + agents[agent].icon + ".svg";
  // Codex includes a white background. Tinting the whole SVG hides its logo.
  return (agent === "pi" ? svg(path).text_color(t.foreground) : image(path)).size(agent === "pi" ? 19 : 15).flex_none();
};
const pad = value => String(value).padStart(2, "0");
const GROUP_HEIGHT = 30, ROW_HEIGHT = 44, RECENT_LIMIT = 12;
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;

function elapsed(updated, now = Date.now()) {
  const minutes = Math.floor((now - updated) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  if (minutes < 10080) return Math.floor(minutes / 1440) + "d";
  const date = new Date(updated);
  return months[date.getMonth()] + " " + date.getDate();
}

function grouped(items, now = new Date()) {
  const rows = [], today = day(now);
  let previous;
  for (const item of items) {
    const date = new Date(item.updated), age = today - day(date);
    const group = age <= 0 ? "Today" : age === 1 ? "Yesterday" : age < 7 ? "Previous 7 days"
      : months[date.getMonth()] + " " + date.getFullYear();
    if (group !== previous) {
      rows.push({ key: "group-" + group, group });
      previous = group;
    }
    const when = age <= 1 ? pad(date.getHours()) + ":" + pad(date.getMinutes())
      : months[date.getMonth()] + " " + date.getDate();
    rows.push({ ...item, when });
  }
  return rows;
}

function button(t, id, label, action, active = false) {
  return h_flex().id(id).flex_none().items_center().justify_center().px(7).gap(4).h(25).rounded(5)
    .text_size(12).text_color(active ? t.foreground : t.muted).cursor_pointer()
    .when(active, el => el.bg(t.raised))
    .hover(s => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => action(cx)).child(label);
}

// Follow the same glyphs and theme roles as Projects. Herdr's "done" is an
// unread reply, independent of whether the user put a thread away.
function indicator(t, status) {
  const color = t[status] ?? t.dim;
  const label = { blocked: "Needs you", working: "Working", done: "New reply", idle: "Open" }[status];
  return h_flex().w(14).flex_none().items_center().justify_center().text_color(color).accessibility_label(label)
    .when(status === "blocked", el => el.child(div().text_size(12).font_semibold().child("!")))
    .when(status === "working", el => el.child(icon("spinner", 12).spin(900)))
    .when(status === "done", el => el.child(div().size(7).rounded_full().bg(color)))
    .when(status === "idle", el => el.child(div().size(7).rounded_full().border_1().border_color(color)));
}

export default class Sessions extends View {
  init(_props, cx) {
    this.items = [];
    this.rows = [];
    this.mode = "recent";
    this.scope = "project";
    this.agent = null;
    this.generation = 0;
    this.live = new Map();
    this.input = InputState.new({ placeholder: "Search sessions…" });
    this.scroll = VirtualListScrollHandle.new();
    this.input.on("change", (_e, cx) => {
      if (this.input.value().trim() !== this.query) this.search(cx, 320);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.search(cx));
  }

  close() {
    this.closed = true;
    this.invalidate();
    this.input.release();
    this.scroll.release();
  }

  invalidate() {
    this.generation++;
    this.timer?.cancel();
    this.timer = null;
    this.preview = this.click = this.more = this.error = null;
    this.expanded = this.picker = this.loading = false;
  }

  current(ticket) {
    if (this.closed || ticket !== this.generation) return false;
    if (this.where && this.where.key === location()?.key) return true;
    // A hidden stack child may receive no render at all until it reopens.
    // Don't leave a cancelled read looking like a load in progress.
    this.where = null;
    this.invalidate();
    return false;
  }

  sync(cx) {
    const where = checking() ? null : location();
    if (where?.key === this.where?.key) return;
    this.where = where;
    this.watch = null;
    this.live.clear();
    this.invalidate();
    this.items = this.rows = [];
    this.root = null;
    if (!where || where.remote) return;
    this.search(cx);
  }

  observe(cx) {
    const terminals = localTerminals(), refs = identities(terminals);
    const signature = JSON.stringify(refs);
    if (this.watch?.signature === signature) {
      const statuses = terminals.map(t => t.status).join();
      if (this.watch.statuses !== statuses) {
        this.watch.statuses = statuses;
        this.watch.terminals = terminals;
        this.rebuild();
      }
      return;
    }
    const where = this.where;
    const watch = this.watch = { signature, terminals, statuses: terminals.map(t => t.status).join(), running: {} };
    this.rebuild();
    if (!refs.length) return;
    cx.spawn(async cx => {
      try {
        const reply = await read(where, { op: "running", terminals: refs });
        if (this.closed || this.watch !== watch) return;
        if (location()?.key !== where.key) { this.watch = null; return; }
        watch.running = reply.running || {};
        this.rebuild();
        cx.notify();
      } catch { /* History remains available even if no process can be identified. */ }
    });
  }

  rebuild() {
    const watch = this.watch;
    this.live = liveRows(this.items, watch?.terminals || [], watch?.running || {}, this.where.windows);
    this.rows = this.mode === "history" ? grouped(this.items) : this.query ? this.items
      : this.items.filter((item, i) => i < RECENT_LIMIT || this.live.has(item.key));
    this.heights = this.rows.map(r => r.group ? GROUP_HEIGHT : ROW_HEIGHT);
  }

  search(cx, delay = 0) {
    if (!this.where || this.where.remote || this.closed) return;
    this.invalidate();
    this.items = this.rows = [];
    this.live.clear();
    this.scroll.scroll_to_item(0);
    this.query = this.input.value().trim();
    this.loading = true;
    const ticket = this.generation;
    const start = cx => {
      if (this.current(ticket)) this.load(cx);
    };
    if (delay) this.timer = cx.timer.after(delay, start);
    else start(cx);
  }

  load(cx) {
    const ticket = this.generation, where = this.where;
    const scope = this.mode === "history" && where.cwd ? this.scope : "all";
    const args = { op: "list", cwd: where.cwd, scope, agent: this.agent, query: this.query };
    const keys = new Set(this.items.map(row => row.key));
    const target = this.items.length + 100;
    this.loading = true;
    this.error = null;
    cx.spawn(async cx => {
      try {
        // Deliver matches progressively. A slow search may finish one
        // outstanding slice, but cannot replace a newer search or project.
        do {
          const result = await read(where, { ...args, before: this.more });
          if (!this.current(ticket)) return;
          this.root = result.root;
          for (const row of result.rows) {
            if (keys.has(row.key)) continue;
            this.items.push(row);
            keys.add(row.key);
          }
          this.rebuild();
          this.more = result.before;
          cx.notify();
        } while (this.more && this.items.length < target);
      } catch (err) {
        if (this.current(ticket)) this.error = err.message;
      } finally {
        if (this.current(ticket)) { this.loading = false; cx.notify(); }
      }
    });
  }

  pick(key, cx) {
    const row = this.items.find(item => item.key === key);
    if (!row || this.starting) return;
    const now = Date.now();
    const target = this.live.get(key);
    if (target) {
      this.click = null;
      this.preview = null;
      return this.resume(row, cx, target.address);
    }
    if (this.click?.key === key && now - this.click.at < 400) {
      this.click = null;
      return this.resume(row, cx);
    }
    this.click = { key, at: now };
    if (this.preview?.row.key === key) return;
    this.show(row, cx);
  }

  show(row, cx, start) {
    const ticket = this.generation;
    const index = this.rows.findIndex(item => item.key === row.key);
    // Open immediately if the row will remain at the same screen position.
    // Lower rows would move under the second click when the preview opens.
    const bottom = this.heights.slice(0, index + 1).reduce((n, h) => n + h, 0) - this.scroll.offset().y;
    const defer = !this.preview?.visible && bottom > this.scroll.viewport_size().height / 2 - 24;
    const state = this.preview = { row, visible: !defer };
    this.error = null;
    if (defer) cx.timer.after(405, cx => {
      if (this.current(ticket) && state === this.preview) {
        state.visible = true;
        if (index >= 0) this.scroll.scroll_to_item(index, "center");
        cx.notify();
      }
    });
    cx.spawn(async cx => {
      try {
        state.page = await read(this.where, { op: "preview", ...reference(row), start, query: this.query });
      } catch (err) { state.error = err.message; }
      if (this.current(ticket) && state === this.preview) cx.notify();
    });
    cx.notify();
  }

  resume(row, cx, jumpTo = null) {
    const ticket = this.generation, where = this.where;
    if (!this.current(ticket) || this.starting || (!jumpTo && this.recent?.key === row.key && Date.now() < this.recent.until)) return;
    const before = localTerminals();
    this.starting = row.key;
    this.error = null;
    cx.spawn(async cx => {
      try {
        // A single click can only navigate. The CLI may have switched
        // sessions in place since the badge was drawn, even under the same PID.
        if (jumpTo) {
          const result = await read(where, { op: "running", terminals: identities(before) });
          if (!this.current(ticket)) return;
          const current = liveRows([row], before, result.running || {}, where.windows).get(row.key);
          if (current?.address !== jumpTo) {
            this.watch = null;
            return this.show(row, cx);
          }
          launch(where, row, { address: jumpTo }, before, this.root);
          return;
        }
        const result = await read(where, { op: "resume", ...reference(row), terminals: identities(before) });
        if (!this.current(ticket) || this.preview?.row.key !== row.key) return;
        launch(where, row, result, before, this.root);
        this.recent = { key: row.key, until: Date.now() + 3500 };
      } catch (err) {
        if (this.current(ticket)) this.error = err.message;
      } finally {
        this.starting = null;
        if (!this.closed) cx.notify();
      }
    });
    cx.notify();
  }

  header(t) {
    const scope = (value, label) => button(t, "sessions-" + value, label, cx => {
      if (value === this.scope) return;
      this.scope = value;
      this.search(cx);
      cx.notify();
    }, value === this.scope);
    return h_flex().pl(12).pr(6).h(35).flex_none().items_center().gap(2)
      .child(div().font_semibold().text_size(13).child("Sessions"))
      .child(div().flex_1())
      .when(this.mode === "history" && !!this.where.cwd && !this.expanded, el =>
        el.child(scope("project", "Project")).child(scope("all", "All")))
      .child(button(t, "refresh-sessions", svg("frame/settings/refresh.svg").size(14), cx => {
        this.watch = null; this.search(cx); cx.notify();
      }).tooltip("Refresh sessions"));
  }

  filters(t) {
    const tab = (mode, label) => {
      const selected = this.mode === mode;
      return h_flex().id("sessions-" + mode).h(31).px(3).items_center().cursor_pointer()
        .text_size(12.5).text_color(selected ? t.foreground : t.dim)
        .hover(s => s.text_color(t.foreground))
        .when(selected, el => el.font_semibold().border_b(2).border_color(t.accent))
        .on_click((_e, cx) => {
          if (selected) return;
          this.mode = mode;
          this.search(cx);
          cx.notify();
        }).child(label);
    };
    return v_flex().flex_none().px(10).gap(5).pb(4)
      .child(h_flex().h(30).items_center().px(8).gap(7).rounded(5).bg(t.background)
        .border_1().border_color(t.input)
        .child(icon("search", 16).text_color(t.dim))
        .child(Input.new(this.input).flex_1().min_w(0).text_size(13).text_color(t.foreground))
        .when(!!this.input.value(), el => el.child(button(t, "sessions-clear", icon("x", 12), cx => {
          this.input.set_value(""); this.input.focus(); this.search(cx); cx.notify();
        }))))
      .child(h_flex().items_center().gap(7).border_b(1).border_color(t.border)
        .child(tab("recent", "Recent")).child(tab("history", "History")).child(div().flex_1())
        .child(button(t, "sessions-filter", this.agent ? agents[this.agent].label : "All agents",
          cx => { this.picker = !this.picker; cx.notify(); }, this.picker).child(icon("chevron-down", 11))))
      .when(this.picker, el => el.child(v_flex().gap(1).bg(t.popover).p(4).rounded(6)
        .children([null, ...Object.keys(agents)].map(id =>
          button(t, "filter-" + id, id ? agents[id].label : "All agents", cx => {
            this.agent = id; this.search(cx); cx.notify();
          }, id === this.agent)))));
  }

  row(t, row) {
    if (row.group) return h_flex().h(GROUP_HEIGHT).items_center().px(10).gap(9)
      .child(div().text_size(12).text_color(t.muted).font_semibold().child(row.group))
      .child(div().flex_1().h(1).bg(t.border));
    const active = this.preview?.row.key === row.key || this.starting === row.key;
    const live = this.live.get(row.key);
    const folder = row.cwd.split(/[\\/]/).filter(Boolean).pop() || row.cwd;
    return h_flex().h(ROW_HEIGHT).w_full().items_center().px(10).gap(9).rounded(5).cursor_pointer()
      .when(active, el => el.relative().bg(t.raised)
        .child(div().absolute().left(0).top(7).bottom(7).w(2).rounded(1).bg(t.accent)))
      .hover(s => s.bg(t.hover))
      .child(logo(row.agent, t))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(row.title))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(row.when || elapsed(row.updated)))
          .when(!!live, el => el.child(indicator(t, live.status))))
        .child(div().truncate().text_size(11.5).text_color(t.muted)
          .child(row.match || (this.mode === "recent" ? folder : agents[row.agent].label + " · " + folder))));
  }

  list(t) {
    const rows = this.rows;
    const empty = this.loading ? (this.query ? "Searching…" : "Loading…")
      : this.error ? "" : this.query ? "No matching sessions" : "No sessions";
    return v_flex().flex_1().min_h(0).px(5)
      .child(div().relative().flex_1().min_h(0)
        .when(!rows.length, el => el.child(div().px(10).pt(14).text_size(12).text_color(t.dim).child(empty)))
        .when(rows.length > 0, el => el.child(div().absolute().inset_0()
          .child(v_virtual_list("session-list", rows.length, this.heights, i => rows[i].key,
            range => rows.slice(range.start, range.end).map(row => this.row(t, row)))
            .size_full().track_scroll(this.scroll).on_item_click((key, cx) => this.pick(key, cx))))
          .child(Scrollbar.vertical("session-list").viewport_from_layout().absolute().inset_0())))
      .when(!!this.more && !this.loading && (this.mode === "history" || !!this.query), el => el.child(button(t, "session-more", "Show more", cx => {
        if (!this.loading) { this.load(cx); cx.notify(); }
      })));
  }

  details(t) {
    const { row, page, error } = this.preview;
    const go = start => cx => this.show(row, cx, start);
    return v_flex().flex_1().min_h(0).border_t(1).border_color(t.border).px(11).py(7).gap(5)
      .child(h_flex().gap(6).items_center().flex_none()
        .child(logo(row.agent, t))
        .child(div().flex_1().truncate().min_w(0).text_size(12).font_semibold().child(agents[row.agent].label))
        .child(button(t, "session-resume", this.starting ? "Opening…" : "Resume", cx => this.resume(row, cx), true)
          .tooltip("Resume or focus the running terminal"))
        .child(button(t, "session-expand", icon(this.expanded ? "minus" : "plus", 13),
          cx => { this.expanded = !this.expanded; cx.notify(); }).tooltip(this.expanded ? "Collapse preview" : "Expand preview"))
        .child(button(t, "session-close", icon("x", 13), cx => {
          this.preview = this.click = null; this.expanded = false; cx.notify();
        }).tooltip("Close preview")))
      .child(div().flex_none().id("session-cwd").truncate().text_size(11.5).text_color(t.muted)
        .tooltip(row.cwd).child(row.cwd))
      .child(v_flex().id("session-" + row.key + "-" + page?.start).flex_1().min_h(0).gap(9)
        .overflow_y_scrollbar().pr(6).py(5)
        .when(!page || !page.total, el => el.child(div().text_color(t.muted).child(error || (page ? "No messages" : "Loading…"))))
        .when(page?.earlier != null, el => el.child(button(t, "session-earlier", "Earlier messages", go(page.earlier))))
        .children((page?.messages ?? []).map(msg => v_flex().flex_none().gap(4).w_full()
          .child(div().text_size(11.5).font_semibold().text_color(msg.role === "user" ? t.accent : t.muted)
            .child(msg.role === "user" ? "You" : agents[row.agent].label))
          .child(div().w_full().text_size(12.5).line_height("18px").child(msg.text))))
        .when(page?.later != null, el => el.child(button(t, "session-later", "Later messages", go(page.later)))));
  }

  render(cx) {
    this.sync(cx);
    const t = theme();
    if (!this.where) return div();
    if (this.where.remote) return div().p(14).text_size(12).text_color(t.muted).child("Select a local project to browse sessions.");
    this.observe(cx);
    return v_flex().id("loopy-sessions").size_full().min_h(0).min_w(0).text_size(12.5).text_color(t.foreground)
      .child(this.header(t))
      .when(!this.expanded, el => el.child(this.filters(t)))
      .when(!!this.error, el => el.child(div().px(12).py(5).text_size(12).text_color(t.blocked).child(this.error)))
      .when(!this.expanded, el => el.child(this.list(t)))
      .when(!!this.preview?.visible, el => el.child(this.details(t)));
  }
}
