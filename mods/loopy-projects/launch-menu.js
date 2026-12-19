// Adapted from Herdr Desktop 0.1.21 new-menu (Apache-2.0, see NOTICE).
import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, spaces, panes, knownAgents, openOverlay, closeOverlay, props, window, keys, settings, shared, setShared } from "herdr";
import { startTerminal } from "./launch.js";
import { formatShortcut } from "./shortcut.js";

// Keep only presentation data in Loopy's cache. Commands come from Herdr
// when an entry is selected, never from a restored menu snapshot.
const KNOWN = "loopy-projects.launch-menu";
const display = ({ key, name, installed, icon, tint }) => ({ key, name, installed, icon, tint });
function sameAgents(cached, agents) {
  return Array.isArray(cached) && cached.length === agents.length && agents.every((agent, i) =>
    Object.keys(agent).every(field => cached[i]?.[field] === agent[field]));
}

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export class LaunchMenu {
  constructor(cx) {
    // After an await, props() may belong to a different view.
    this.overlay = props().overlay;
    const space = spaces().find(s => s.active);
    this.space = space?.id;
    this.machine = space?.machine;
    this.wsl = settings().wsl;
    this.where = JSON.stringify([this.machine ?? null, this.wsl || null]);
    const cached = shared(KNOWN)?.[this.where];
    this.agents = Array.isArray(cached) ? cached : [];
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.refresh(cx);
  }

  active() {
    const space = spaces().find(s => s.active);
    return !this.closed && this.wsl === settings().wsl && this.machine === space?.machine && this.space === space?.id;
  }

  close() {
    this.closed = true;
  }

  choose(key, cx) {
    if (this.selected || this.failed || !this.active()) return;
    this.selected = key;
    // A quick click can share the opening check. Remember the displayed key,
    // since Herdr can reorder the list by usage while the menu is open.
    if (!this.checking) this.refresh(cx);
  }

  refresh(cx) {
    this.checking = true;
    cx.spawn(async cx => {
      let agents;
      try {
        agents = await knownAgents({ on: this.machine });
      } catch {
        if (this.active()) { this.failed = true; cx.notify(); }
        return;
      } finally { this.checking = false; }
      if (!this.active()) return;
      const rows = agents.map(display);
      const changed = !sameAgents(this.agents, rows);
      this.agents = rows;
      const current = shared(KNOWN);
      if (changed && !sameAgents(current?.[this.where], rows)) {
        setShared(KNOWN, { ...current, [this.where]: rows });
      } else if (changed) cx.notify();
      if (!this.selected) return;
      const agent = agents.find(a => a.key === this.selected && a.installed);
      this.selected = null;
      if (!agent?.run?.length) return;
      this.close();
      closeOverlay(this.overlay);
      startTerminal("tab.new", { space: this.space, argv: agent.run });
    });
  }

  row(id, icon, name, action, hint = "", enabled = true) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click((_e, cx) => {
        if (!enabled || this.closed) return;
        if (!action) return this.choose(id, cx);
        this.close();
        closeOverlay(this.overlay);
        action();
      })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }
  render(t) {
    const space = spaces().find(s => s.active);
    const installed = this.agents.filter(a => a.installed);
    const choices = this.failed ? installed : [...installed, ...this.agents.filter(a => !a.installed).slice(0, 2)];
    return v_flex().min_h(0).w_full().h(Math.min(491, 167 + Math.max(1, choices.length + (this.failed ? 1 : 0)) * 31)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (agent) this.choose(agent.key, cx);
      })
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => startTerminal("tab.new", { space: space?.id }), shortcut("tab.new")))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.name,
          null, a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed && !this.failed)))
        .when(this.failed || this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not check installed agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), shortcut("space.new")))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space)))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space)));
  }
}
