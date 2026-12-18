// Adapted from Herdr Desktop 0.1.21 new-menu (Apache-2.0, see NOTICE).
import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, spaces, panes, knownAgents, openOverlay, closeOverlay, props, window, keys, settings, shared, setShared } from "herdr";
import { startTerminal } from "./launch.js";
import { formatShortcut } from "./shortcut.js";

const KNOWN = "new-menu.agents";

// Numeric shortcuts follow the list order. Program fields are scalar except
// for the command's argv, and a restored snapshot can have different key order.
function sameAgents(cached, agents) {
  return Array.isArray(cached) && cached.length === agents.length && agents.every((agent, i) => {
    const prev = cached[i];
    const fields = Object.keys(agent);
    return prev && fields.length === Object.keys(prev).length && fields.every(key => {
      if (key !== "run") return prev[key] === agent[key];
      return Array.isArray(prev.run) && prev.run.length === agent.run.length &&
        agent.run.every((arg, j) => arg === prev.run[j]);
    });
  });
}

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export class LaunchMenu {
  constructor(cx) {
    const machine = spaces().find(s => s.active)?.machine;
    const wsl = settings().wsl;
    const where = machine ?? "";
    const cached = shared(KNOWN)?.[where];
    this.agents = Array.isArray(cached) ? cached : [];
    this.sameHost = () => wsl === settings().wsl && machine === spaces().find(s => s.active)?.machine;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async cx => {
      try {
        // Herdr caches installation checks and refreshes the command list and
        // ranking. Only broadcast a changed result, since setShared redraws all mods.
        const agents = await knownAgents({ on: machine });
        if (sameAgents(this.agents, agents) || !this.sameHost()) return;
        this.agents = agents;
        const current = shared(KNOWN);
        if (!sameAgents(current?.[where], agents)) return setShared(KNOWN, { ...current, [where]: agents });
      }
      catch { this.failed = true; }
      cx.notify();
    });
  }
  row(id, icon, name, action, hint = "", enabled = true) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click(() => { if (enabled) { closeOverlay(props().overlay); action(); } })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }
  render(t) {
    const space = spaces().find(s => s.active);
    const startAgent = agent => this.sameHost() && startTerminal("tab.new", { space: space?.id, argv: agent.run });
    const installed = this.agents.filter(a => a.installed);
    const choices = this.failed ? installed : [...installed, ...this.agents.filter(a => !a.installed).slice(0, 2)];
    return v_flex().min_h(0).w_full().h(Math.min(491, 167 + Math.max(1, choices.length + (this.failed ? 1 : 0)) * 31)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        closeOverlay(props().overlay);
        startAgent(agent);
      })
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => startTerminal("tab.new", { space: space?.id }), shortcut("tab.new")))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.name,
          () => startAgent(a), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(this.failed || this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not check installed agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), shortcut("space.new")))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space)))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space)));
  }
}
