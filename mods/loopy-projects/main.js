// Loopy Projects. Space controls and the compact state marks are adapted
// from Herdr Desktop's sheet-side (Apache-2.0, see NOTICE).
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { agents, checking, focused, layout, layoutOptions, panes, props, run, setAgentOrder, settings, shared, spaces, terminals, theme, window } from "herdr";
import { Launcher, launchTab } from "./launch.js";
import { LaunchMenu } from "./launch-menu.js";
import { ActivityBar, SidebarDivider, listenForActions, paletteHeader, takeAction } from "./activity.js";
import { SpaceList, projectMark } from "./spaces.js";
import { projectTree, noteKey, jump, walk, titles } from "./tree.js";
import { Details } from "./details.js";
import { editNote, icon, Note, withCard } from "./card.js";
import { iconKey, validIcon } from "./catalog.js";
import { customMark, IconPicker, openIcons } from "./icons.js";
import { ProjectMenu, TerminalColorMenu, openMenu, iconTarget } from "./menu.js";
import { openTerminalColors, terminalColors } from "./terminal-colors.js";

const stop = (_e, cx) => cx.stop_propagation();
const label = value => div().flex_1().min_w(0).truncate().child(value);
// Popup copies have their own module scope. Share just their live IDs in
// this window so closing a menu cannot also clear its new icon picker.
const popupKey = Symbol.for("loopy-projects.popups");
const popupOpen = () => globalThis[popupKey]?.size > 0;

function programIcon(t, node, color) {
  const p = node.program;
  // Tinting the multicolor Codex SVG also tints its white background.
  if (p?.icon && !p.shell && p.key !== "program" && p.key !== "agent") {
    const tint = p.tint && p.icon !== "icons/codex.svg";
    return (tint ? svg(p.icon).text_color(color ?? t.foreground) : image(p.icon)).size(15).flex_none();
  }
  if (node.isAgent) {
    const name = { agy: "antigravity", antigravity: "antigravity", "claude-code": "claude",
      claude: "claude", codex: "codex", gemini: "gemini" }[node.app?.toLowerCase()];
    if (name) return name === "gemini" ? svg("icons/gemini.svg").size(15).text_color(t.accent)
      : image("icons/" + name + ".svg").size(15).flex_none();
    return svg("icons/agent.svg").size(15).flex_none().text_color(color ?? t.muted);
  }
  return icon("terminal", 14).text_color(color ?? t.muted);
}

function indicator(t, state, count, showLabel = false) {
  const color = t[state] ?? t.dim;
  return h_flex().flex_none().items_center().justify_center().gap(3).text_size(12).text_color(color)
    .when(state === "blocked", el => el.child(div().size(15).rounded_full().border_1().border_color(color)
      .text_center().text_color(color).line_height("13px").font_semibold().child("!")))
    .when(state === "working", el => el.child(icon("spinner", 12).spin(900)))
    .when(state === "done", el => el.child(div().size(7).rounded_full().bg(color)))
    .when(state === "idle", el => el.child(div().size(7).rounded_full().border_1().border_color(color)))
    .when(Boolean(count), el => el.child(String(count)))
    .when(showLabel && state !== "idle", el => el.child(state === "done" ? "New reply" : titles[state]));
}

function selectedRow(el, t) {
  return el.relative().bg(t.list_selection ?? t.selected)
    .child(div().absolute().left(0).top(2).bottom(2).w(2).rounded(1).bg(t.accent));
}

export default class Projects extends View {
  init(_props, cx) {
    const options = props();
    if (options?.sidebarDivider) { this.overlay = new SidebarDivider(); return; }
    if (options?.launchTicket) {
      this.overlay = { render: t => div().size_full().bg(t.background)
        .when(!!this.launchFailed, el => el.p(12).text_color(t.muted).child("Launch interrupted. Close this tab and try again.")) };
      launchTab(options.launchTicket, cx, () => { this.launchFailed = true; });
      return;
    }
    if (options?.launchMenu) this.overlay = new LaunchMenu(cx);
    else if (options?.note) this.overlay = new Note(options);
    else if (options?.projectMenu) this.overlay = new ProjectMenu(options, cx);
    else if (options?.target?.terminal) this.overlay = new TerminalColorMenu(options, cx);
    else if (options?.iconPicker) this.overlay = new IconPicker(options);
    if (this.overlay) {
      this.popupId = options.overlay;
      if (this.popupId != null) (globalThis[popupKey] ??= new Set()).add(this.popupId);
      return;
    }
    if (options?.activity && !checking()) this.launcher = new Launcher(cx);
    if (!checking()) listenForActions(cx, this.launcher);
    if (options?.activity) { this.overlay = new ActivityBar(); return; }
    if (options?.paletteHeader) { this.overlay = { render: paletteHeader }; return; }
    this.list = new SpaceList(cx, !checking());
    this.details = new Details();
    this.scroll = ScrollHandle.new();
    this.environment = settings().wsl ? "wsl:" + settings().wsl : window()?.platform;
    try { this.folds = new Map(JSON.parse(localStorage.getItem("folds") || "[]")); }
    catch { this.folds = new Map(); }
  }

  async close() {
    this.launcher?.close();
    this.overlay?.close?.();
    // Herdr also calls close for Escape and clicks outside the popup.
    if (this.popupId != null) globalThis[popupKey]?.delete(this.popupId);
  }

  action(command, cx) {
    if (command === "note" && this.active) editNote(this.active);
    if (command === "icon" && this.active) openIcons(iconTarget(this.active));
    if (command === "terminal-color" && this.focus) openTerminalColors(this.focus.address, this.focus.pane, true);
    if (command === "reveal") this.reveal(this.focus || this.active, cx);
  }

  folded(node) {
    return this.folds.get(node.key) ?? (!node.space && this.foldHelpers);
  }

  setFold(node, closed) {
    this.folds.delete(node.key);
    this.folds.set(node.key, closed);
    if (this.folds.size > 512) this.folds.delete(this.folds.keys().next().value);
    this.list.save("folds", [...this.folds]);
  }

  // Explicit navigation opens only the ancestors of the target. A status
  // change on a background terminal never undoes a user's fold.
  reveal(target, cx) {
    if (!target) return;
    const machine = target.owner.machine ?? null;
    if (this.list.folded.delete(machine)) this.list.save("machines.folded", [...this.list.folded]);
    for (let p = target.parent; p; p = p.parent) if (this.folded(p)) this.setFold(p, false);
    this.revealed = null;
    cx.notify();
  }

  chevron(t, node, closed) {
    const slot = h_flex().w(17).h(22).items_center().justify_center().flex_none();
    if (!node.children.length) return slot;
    return slot.id("toggle-" + node.key).rounded(4).text_color(t.dim).cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); this.setFold(node, !closed); cx.notify(); })
      .child(icon(closed ? "chevron-right" : "chevron-down", 12));
  }

  badge(t, node, state) {
    const count = node.counts[state];
    return indicator(t, state, this.width < 215 && count === 1 ? null : count).id(state + "-" + node.key)
      .tooltip(titles[state] + " · " + count + " · Go to agent").cursor_pointer()
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        let target = node;
        while (target && target.status !== state) target = target.children.find(c => c.counts[state]);
        if (target) { this.reveal(target, cx); jump(target, run); }
      });
  }

  beginRename(space, cx) {
    this.cancelDrag(cx);
    if (!this.nameInput) {
      this.nameInput = InputState.new({ placeholder: "Automatic name" });
      this.nameFocus = cx.focus_handle();
      this.nameInput.on("submit", (_e, cx) => this.finishRename(true, cx));
      this.nameInput.on("blur", (_e, cx) => this.finishRename(true, cx));
    }
    this.edit = { id: space.id, before: space.name };
    this.nameInput.set_value(space.name);
    this.nameInput.set_selected_range({ start: 0, end: space.name.length });
    this.nameInput.focus();
    cx.notify();
  }

  finishRename(save, cx) {
    if (!this.edit) return;
    const { id, before } = this.edit;
    this.edit = null;
    const name = this.nameInput.value().trim();
    this.nameInput.blur();
    // A closing space or a concurrent rename must not redirect this edit.
    if (save && name !== before && spaces().some(s => s.id === id && s.name === before)) {
      run("space.rename", { id, name });
    }
    cx.notify();
  }

  projectName(t, space, name, selected) {
    if (this.edit?.id !== space.id) {
      return label(name).id("name-" + space.id).font_semibold().text_color(selected ? t.foreground : t.muted)
        .on_mouse_down("left", (e, cx) => {
          // Let the first press reach the row for selection and reordering.
          if (e.click_count !== 2) return;
          cx.stop_propagation();
          this.beginRename(space, cx);
        });
    }
    return h_flex().id("edit-name-" + space.id).track_focus(this.nameFocus).flex_1().min_w(0)
      .on_mouse_down("left", stop).on_mouse_up("left", stop).on_mouse_down("right", stop)
      .on_mouse_down_out((_e, cx) => this.finishRename(true, cx))
      .on_key_down((e, cx) => {
        if (e.key === "escape") { cx.stop_propagation(); this.finishRename(false, cx); }
      })
      .child(Input.new(this.nameInput).w_full().h(23).px(4).rounded(4).border_1()
        .border_color(t.accent).bg(t.background).text_color(t.foreground).text_size(14));
  }

  project(t, node, depth, closed, colors) {
    const { space, branch, repo, counts } = node;
    const { mark, label: name } = projectMark(t, space.name, colors[space.id], this.rail);
    const badge = node.customIcon ? customMark(node.customIcon, this.rail ? 21 : 17)
      : repo?.linked && !this.rail ? icon("branch", 14).text_color(t.muted) : mark;
    const blocked = Boolean(this.cardsPaused || this.edit || popupOpen());
    const card = trigger => blocked ? trigger : withCard(t, node, trigger, this.details,
      node.customIcon ? customMark(node.customIcon, 18) : null);
    const selected = (space.active && (!this.focus || closed)) || (closed && node.containsFocus);
    const base = h_flex().id(node.key).relative().items_center().flex_none().rounded(6).cursor_pointer()
      .when(selected, el => selectedRow(el, t))
      .when(!selected, el => el.hover(s => s.bg(t.hover)))
      .on_mouse_down("right", (_e, cx) => {
        // Unmount even an already open card before the popup is created.
        this.cardsPaused = true;
        cx.notify();
        openMenu(node);
      })
      .on_mouse_move((e, cx) => {
        // A menu can hand off to Herdr's rename dialog. Wait for fresh
        // pointer movement on an exposed row before arming hover again.
        // A popup opened elsewhere need not re-render this sidebar.
        const paused = popupOpen();
        if (!e.pressed_button && !this.edit && paused !== blocked) {
          this.cardsPaused = paused;
          cx.notify();
        }
        if (!this.drag || this.rail) return;
        const over = this.drag.machine === space.machine ? space.id : null;
        if (this.drag.over !== over) { this.drag.over = over; cx.notify(); }
      });
    if (this.rail) {
      const trigger = base.w(32).h(29).justify_center().on_click(() => jump(node, run)).child(badge)
        .when(Boolean(node.urgent), el => el.child(div().absolute().right(1).bottom(2).size(7).rounded_full().bg(t[node.urgent])));
      return h_flex().h(31).flex_none().justify_center().child(card(trigger));
    }
    const drag = this.drag, over = drag && drag.over === space.id && drag.id !== space.id;
    const trigger = base.w_full().h(branch ? 42 : 30).pl(3 + depth * 16).pr(8).gap(4)
      .when(drag?.id === space.id && drag.over !== space.id, el => el.opacity(0.55))
      .when(Boolean(over), el => el.child(div().absolute().left(0).right(0).h(2).bg(t.accent)
        .when(drag.index < node.index, e => e.bottom(0)).when(drag.index > node.index, e => e.top(0))))
      .on_mouse_down("left", () => {
        this.drag = { id: space.id, over: space.id, machine: space.machine, index: node.index };
      })
      .on_mouse_up("left", (_e, cx) => {
        const pressed = this.drag;
        this.cancelDrag(cx);
        if (pressed?.id === space.id) jump(node, run);
        else if (pressed?.over === space.id) run("space.move", { id: pressed.id, index: node.index + 1 });
      })
      .child(this.chevron(t, node, closed))
      .child(h_flex().w(17).flex_none().justify_center().items_center().child(badge))
      .child(v_flex().flex_1().min_w(0).pl(2)
        .child(h_flex().items_center().gap(4)
          .child(this.projectName(t, space, name, space.active || selected))
          .when(Boolean(node.note), el => el.child(icon("file-text", 11).text_color(t.dim))))
        .when(Boolean(branch), el => el.child(h_flex().gap(4).items_center().text_size(12).text_color(t.muted)
          .child(icon("git-branch", 11)).child(label(branch))
          .when(repo?.ahead > 0, row => row.child("↑" + repo.ahead))
          .when(repo?.behind > 0, row => row.child("↓" + repo.behind)))))
      .when(counts.blocked > 0, el => el.child(this.badge(t, node, "blocked")))
      .when(counts.working > 0, el => el.child(this.badge(t, node, "working")))
      .when(!counts.blocked && !counts.working && counts.done > 0, el => el.child(this.badge(t, node, "done")))
      .when(closed && !counts.blocked && !counts.working && !counts.done, el => el.child(div().text_color(t.dim).text_size(12).child(String(counts.agents + counts.shells))));
    return v_flex().h(branch ? 44 : 32).flex_none().justify_center().child(card(trigger));
  }

  cancelDrag(cx) {
    if (!this.drag) return;
    this.drag = null;
    cx.notify();
  }

  session(t, node, depth, closed, color) {
    const active = node.active || (closed && node.containsFocus);
    const state = closed ? node.urgent : node.status;
    const subtitle = [node.program?.name, node.label, titles[state]].filter(Boolean);
    const pin = this.hover === node.key || node.pinned;
    const inset = Math.min(depth * 16, Math.max(18, this.width - 150));
    const showLabel = this.width - inset >= 260 && !(closed && node.children.length);
    return h_flex().id(node.key).h(26).flex_none().items_center().rounded(5).gap(5).pr(9)
      .pl(inset)
      .when(active, el => selectedRow(el, t))
      .when(!active, el => el.hover(s => s.bg(t.hover)))
      .cursor_pointer().tooltip([...new Set(subtitle)].join(" · "))
      .on_click(() => jump(node, run))
      .on_hover((over, cx) => {
        if (over) this.hover = node.key;
        else if (this.hover === node.key) this.hover = null;
        cx.notify();
      })
      .child(h_flex().h_full().border_l(1).border_color(t.border).items_center().child(this.chevron(t, node, closed)))
      .child(programIcon(t, node, color))
      .child(label(node.label).text_color(color ?? (active || node.isAgent ? t.foreground : t.muted)))
      .when(node.reported && !pin, el => el.child(div().w(16).flex_none()))
      .when(node.reported && pin, el => el.child(
        div().id("pin-" + node.key).p(2).rounded(4).flex_none().text_color(node.pinned ? t.accent : t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(node.pinned ? "Unpin" : "Pin in project")
          .on_click((_e, cx) => { cx.stop_propagation(); run("terminal.pin", { terminal: node.address, pinned: !node.pinned }); })
          .child(icon(node.pinned && this.hover === node.key ? "pin-off" : "pin", 12))))
      .when(closed && node.children.length > 0, el => el.child(div().text_size(12).text_color(t.dim).child(String(node.counts.agents + node.counts.shells - 1))))
      .when(Boolean(state), el => el.child(indicator(t, state, null, showLabel)));
  }

  heading(t) {
    const waiting = this.sessions.filter(n => n.status === "blocked");
    return h_flex().h(32).flex_none().pl(this.rail ? 0 : 12).pr(this.rail ? 0 : 6).gap(8).items_center().text_size(13).font_semibold().text_color(t.foreground)
      .when(this.rail, el => el.justify_center())
      .when(!this.rail, el => el.child(label("Projects")))
      .when(!this.rail && waiting.length > 0, el => el.child(h_flex().id("waiting").h(24).items_center().gap(4)
        .cursor_pointer().text_size(12).text_color(t.blocked).child(indicator(t, "blocked"))
        .tooltip("Go to next waiting agent").on_click((_e, cx) => {
          const next = waiting[(waiting.indexOf(this.focus) + 1) % waiting.length];
          this.reveal(next, cx);
          jump(next, run);
        }).child(`${waiting.length} waiting`)))
      .child(h_flex().id("new-project").size(24).rounded(6).items_center().justify_center()
        .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip("New project")
        .on_click(() => run("space.new")).child(icon("plus", 14)));
  }

  render(cx) {
    const t = theme();
    if (this.launcher?.recheck) this.launcher.detect(cx, true);
    if (this.overlay) return this.overlay.render(t);
    const all = spaces();
    const side = layout()?.children?.find(n => n.id === "sidebar");
    const grip = side?.children?.find(n => n.id === "sidebar-divider");
    this.width = (side?.size?.px ?? 268) - (grip?.size?.px ?? 0);
    this.rail = this.width < 160;
    if (this.edit && (this.rail || !all.some(s => s.id === this.edit.id))) this.edit = null;
    this.foldHelpers = layoutOptions().helpers === "folded";
    const roots = projectTree(all, panes(), agents(), terminals(), focused(), this.list.git);
    this.sessions = [];
    this.active = this.focus = null;
    walk(roots, node => {
      node.owner = node.space || node.parent.owner;
      for (const child of node.children) child.parent = node;
      if (node.space) {
        if (node.active) this.active = node;
        node.noteKey = noteKey(node.space, this.environment);
        node.note = shared(node.noteKey);
        node.iconKey = iconKey(node.space, this.environment);
        const saved = shared(node.iconKey);
        node.customIcon = validIcon(saved) ? saved : null;
      } else {
        if (node.active) this.focus = node;
        this.sessions.push(node);
      }
    });
    if (!checking()) {
      this.list.resume(cx, side);
      takeAction(cx, (command, cx) => this.action(command, cx));
    }
    setAgentOrder(this.sessions.filter(n => n.reported).map(n => n.address));
    const colors = this.list.colors(all);
    const sessions = terminalColors(t);
    this.activeAt = -1;
    const rows = this.list.grouped(t, this.rail, roots, (projects, offset) => {
      const output = [];
      walk(projects, (node, depth) => {
        const closed = this.rail || this.folded(node);
        if (node.active || (closed && node.containsFocus)) this.activeAt = offset + output.length;
        output.push(node.space ? this.project(t, node, depth, closed, colors)
          : this.session(t, node, depth, closed, sessions.color(node.address)));
        return !closed;
      });
      return output;
    });
    const key = [this.rail, this.active?.key, this.focus?.key, this.activeAt].join("/");
    if (key !== this.revealed) { this.revealed = key; this.scrollToActive(); }
    return v_flex().size_full().min_h(0).text_size(14)
      .on_window_mouse_move((e, cx) => { if (e.pressed_button !== "left") this.cancelDrag(cx); })
      .child(this.heading(t))
      .child(v_flex().id("projects").flex_1().min_h(0).px(this.rail ? 0 : 5)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scrollToActive(); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => this.cancelDrag(cx)).children(rows));
  }

  scrollToActive() {
    if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
  }
}
