// A single stack keeps the views alive when switching tools. The rail
// stays outside the sidebar so it can always reopen a collapsed view.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, checking, keys, layout, nextCommand, openOverlay, run, settings, shared, setShared, spaces, updates, window } from "herdr";
import { icon } from "./card.js";
import { formatShortcut } from "./shortcut.js";

// Size by visible outline. The VS Code glyph fills its viewBox vertically.
const tools = [
  { id: "projects", label: "Projects and sessions", glyph: () => icon("panel-left", 19) },
  { id: "sessions", label: "Sessions", glyph: () => icon("clock", 20) },
  { id: "files", label: "Files", glyph: () => icon("files", 20) },
  { id: "search", label: "Search", glyph: () => icon("search", 25) },
  { id: "git", label: "Git", glyph: () => svg("mods/loopy-projects/source-control.svg").size(18).flex_none() },
];
const sidebar = () => layout()?.children?.find(node => node.id === "sidebar");
const bodyOf = side => (side?.children?.find(node => node.id === "sidebar-content") ?? side)
  ?.children?.find(node => node.id === "panel-body");
const viewOf = side => bodyOf(side)?.active ?? "projects";
const defaults = { view: "projects", hidden: false };

export function projectsVisible(side = sidebar()) {
  const win = window();
  return win?.visible && win.active !== false && !side?.hidden &&
    !bodyOf(side)?.hidden && viewOf(side) === "projects";
}

function show(view, hidden = false) {
  run("layout.select", { stack: "panel-body", child: view });
  run(hidden ? "layout.hide" : "layout.show", { id: "sidebar" });
}

function select(view) {
  const side = sidebar();
  if (!side?.hidden && viewOf(side) === view) return run("layout.hide", { id: "sidebar" });
  // The search command also focuses the query field after the stack switches.
  if (view === "search") return run("project-search.open");
  show(view);
}

// Palette commands only reach visible copies. Forward a command to the
// Projects list once it is visible and has the current space and terminal.
const request = "loopy-projects.action";
export function listenForActions(cx, launcher) {
  if (checking()) return;
  cx.spawn(async () => {
    for (;;) {
      const command = await nextCommand();
      // Every visible Projects view receives the command. Only the activity bar
      // owns the launcher, even when the sidebar is open or the tool changes.
      launcher?.shortcut(command);
      if (!["reveal", "icon", "note", "terminal-color"].includes(command)) continue;
      const at = Date.now(), previous = shared(request);
      if (previous?.command === command && at - previous.at < 200) continue;
      const side = sidebar();
      if (bodyOf(side) && (side.hidden || viewOf(side) !== "projects")) show("projects");
      setShared(request, { command, at, space: spaces().find(s => s.active)?.id });
    }
  });
}

export function takeAction(cx, act) {
  const pending = shared(request);
  if (!pending) return;
  setShared(request, null);
  if (Date.now() - pending.at > 3000) return;
  cx.timer.after(0, cx => {
    if (spaces().find(s => s.active)?.id === pending.space) act(pending.command, cx);
  });
}

// Keep the stock command palette and window drag region at their original height.
export function paletteHeader(t) {
  const mac = window()?.platform === "macos";
  const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
  return h_flex().size_full().pt(11).pl(mac && !window()?.fullscreen ? 50 : 10).pr(10).items_center()
    .child(h_flex().id("sidebar-palette").h(28).flex_1().min_w(0).items_center().px(9).gap(8).rounded(5)
      .bg(t.surface).border_1().border_color(t.input).text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(icon("search", 16))
      .child(div().flex_1().min_w(0).truncate().text_size(14).child("Search or run"))
      .when(Boolean(hint), el => el.child(div().flex_none().text_size(12).child(hint))));
}

// One handle for all five tools. Measure from the original press, including
// the pointer's offset inside the strip, even after the handle moves.
export class SidebarDivider {
  close() {
    this.drag?.frame?.cancel();
    this.drag = null;
    this.hover = false;
  }

  resize(drag) {
    if (this.drag !== drag || drag.next === drag.last || sidebar()?.hidden) return;
    run("layout.resize", { id: "sidebar", px: drag.next });
    drag.last = drag.next;
  }

  move(drag, x, done, cx) {
    if (this.drag !== drag) return;
    if (x != null) {
      const delta = Math.round((x - drag.x) / drag.zoom);
      if (Math.abs(delta) > 2) drag.reset = false;
      if (drag.reset && !done) return;
      drag.next = Math.max(drag.min, Math.min(drag.max, drag.start + delta));
      if (drag.reset) drag.next = 300;
    }
    // Coalesce high-frequency pointer events. Always apply the release
    // position synchronously, even if the pointer has left the sidebar.
    if (done) {
      drag.frame?.cancel();
      this.resize(drag);
      this.drag = null;
      cx.notify();
    } else if (!drag.frame && drag.next !== drag.last) {
      drag.frame = cx.timer.after(12, () => {
        drag.frame = null;
        this.resize(drag);
      });
    }
  }

  render(t) {
    const drag = this.drag;
    return div().id("sidebar-resize").size_full().relative().cursor_col_resize()
      .accessibility_label("Resize sidebar. Double-click to reset width.")
      .on_hover((over, cx) => {
        if (this.hover === over) return;
        this.hover = over;
        if (!this.drag) cx.notify();
      })
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        const side = sidebar();
        if (!side || side.hidden) return;
        this.drag?.frame?.cancel();
        const start = side.size.px;
        // A quick second grab at a limit can count as a double click.
        // Only reset on release if the second press did not turn into a drag.
        this.drag = { x: e.position.x, start, last: start, next: start, reset: e.click_count === 2,
          min: side.min, max: side.max, zoom: settings().zoom || 1 };
        cx.notify();
      })
      .when(drag, el => el
        .on_window_mouse_move((e, cx) => {
          if (e.pressed_button === "left") this.move(drag, e.position.x, false, cx);
          else this.move(drag, null, true, cx);
        })
        .on_window_mouse_up("left", (e, cx) => this.move(drag, e.position.x, true, cx)))
      .child(div().id(drag ? "sidebar-resize-active" : "sidebar-resize-line").absolute().right(0).top(0).bottom(0).w(4)
        .bg(t.ring ?? t.selected).opacity(drag || this.hover ? 1 : 0)
        .when(!drag, el => el.transition("opacity", { duration: 100, delay: this.hover ? 300 : 0, easing: "ease-out" })));
  }
}

export class ActivityBar {
  // The last view and its visibility are independent. Shortcuts, Reveal in
  // Files and search links can change either without a click on the rail.
  sync(space, side) {
    if (!space || !bodyOf(side) || checking()) return;
    const key = JSON.stringify(["sidebar", settings().wsl ?? null, space.machine ?? null, space.id]);
    const now = { view: viewOf(side), hidden: Boolean(side.hidden) };
    if (this.key !== key) {
      this.key = key;
      let saved;
      try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
      this.last = tools.some(t => t.id === saved?.view) && typeof saved.hidden === "boolean" ? saved : defaults;
      if (now.view !== this.last.view || now.hidden !== this.last.hidden) show(this.last.view, this.last.hidden);
      return;
    }
    if (now.view === this.last.view && now.hidden === this.last.hidden) return;
    this.last = now;
    localStorage.setItem(key, JSON.stringify(now));
  }

  render(t) {
    const side = sidebar();
    this.sync(spaces().find(s => s.active), side);
    const selected = side?.hidden ? null : viewOf(side);
    const waiting = agents().filter(a => ["blocked", "waiting", "error"].includes(a.status)).length;
    const { app, mode } = updates();
    const update = app.ready || (app.available && !(mode === "auto" && app.downloading));
    const button = (id, glyph, title, action, active = false) =>
      h_flex().id("activity-" + id).relative().w_full().h(40).flex_none().items_center().justify_center()
        .accessibility_label(title).tooltip(title).cursor_pointer()
        .text_color(active ? t.foreground : t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(action).child(glyph)
        .when(active, el => el.bg(t.surface).child(div().absolute().left(0).top(5).bottom(5).w(2).rounded(1).bg(t.accent)));
    return v_flex().id("activity-bar").size_full().min_h(0).pt(window()?.platform === "macos" && !window()?.fullscreen ? 36 : 4)
      .pb(4).border_r(1).border_color(t.surface)
      .children(tools.map(({ id, glyph, label }) => {
        const alert = id === "projects" && waiting > 0;
        return button(id, glyph(), alert ? label + " · " + waiting + " waiting" : label, () => select(id), selected === id)
          .when(alert, el => el.child(h_flex().absolute().bottom(2).right(2).size(13).rounded(7).items_center().justify_center()
            .bg(t.blocked).text_color(t.background).text_size(11).font_semibold().child("!")));
      }))
      .child(div().flex_1())
      .child(button("settings", icon("settings", 21), "Settings", () =>
        openOverlay({ mod: "file-explorer", kind: "dialog", width: 760, height: 504, props: { exclude: true } }))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          run("app.settings");
        })
        .when(Boolean(update), el => el.child(div().absolute().top(7).right(7).size(5).rounded_full().bg(t.accent))));
  }
}
