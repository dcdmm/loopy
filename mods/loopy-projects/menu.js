// Adapted from Herdr's sheet-side/menus.js and menu/main.js (Apache-2.0, see NOTICE).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, closeOverlay, keys, notify, openOverlay, panes, run, setShared, settings, shared, spaces, terminalRows, terminals, window } from "herdr";
import { checkout, markFill, PALETTE } from "./spaces.js";
import { icon } from "./card.js";
import { startTerminal } from "./launch.js";
import { formatShortcut } from "./shortcut.js";
import { openIcons } from "./icons.js";
import { terminalColors } from "./terminal-colors.js";

export const iconTarget = node => ({ id: node.space.id, name: node.space.name, key: node.iconKey });

export function openMenu(node) {
  openOverlay({ mod: "loopy-projects", kind: "popup", width: 216, height: 326,
    props: { projectMenu: iconTarget(node), cwd: node.place.cwd, machine: node.place.machine } });
}

const terminalOptions = [...PALETTE, [null, "Reset color"]];

function swatches(t, menu, options, selected, fill) {
  return h_flex().h(33).gap(3).items_center().justify_center().children(options.map(([token, name], i) =>
    h_flex().id(token ?? "reset-color").size(28).items_center().justify_center().rounded(5)
      .tooltip(name).accessibility_label(name).cursor_pointer()
      .when(i === menu.colorAt, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .on_click(() => menu.chooseColor(token))
      .child(token === null ? icon("x", 14).text_color(t.muted)
        : h_flex().size(16).rounded(4).bg(fill(token)).items_center().justify_center()
          .when(token === selected, el => el.child(icon("check", 11).text_color(t.chrome))))));
}

function nextColor(index, key, count) {
  if (index < 0) return key === "left" ? count - 1 : 0;
  return (index + (key === "right" ? 1 : -1) + count) % count;
}

// Local addresses can be reused across cores. Keep only the identity and
// selection bounds until the user explicitly chooses Add to Agent.
function selectionKey(term) {
  if (!term?.selection) return null;
  const { start, end } = term.selection;
  return JSON.stringify([settings().wsl, term.pid, term.created_ms, start.row, start.col, end.row, end.col]);
}

function selectedText(address, { start, end }) {
  if (start.row > end.row || (start.row === end.row && start.col > end.col)) [start, end] = [end, start];
  const tooLong = { error: "Select at most 12,000 characters." };
  if (end.row - start.row > 12000) return tooLong;
  let text = "", row = start.row;
  while (row <= end.row) {
    const count = Math.min(128, end.row - row + 1);
    const page = terminalRows(address, row, count);
    if (!page || page.rows.length !== count || page.total <= end.row) return null;
    for (const { cells, wrapped } of page.rows) {
      const from = row === start.row ? start.col : 0;
      const to = row === end.row ? end.col : Infinity;
      // Endpoints are inclusive screen cells. Wide graphemes occupy two
      // columns but only one array entry. Drop unprinted padding at EOL.
      let col = 0, blanks = 0;
      for (const cell of cells) {
        if (col > to) break;
        col += cell.wide ? 2 : 1;
        if (col <= from) continue;
        if (!cell.text) { blanks++; continue; }
        if (blanks) { text += " ".repeat(blanks); blanks = 0; }
        text += cell.text;
      }
      if (col <= from || (row === end.row && col <= to)) return null;
      if (!wrapped && row < end.row) text += "\n";
      if (text.length > 12000) return tooLong;
      row++;
    }
  }
  return text.trim() ? { text } : { error: "Select some text first." };
}

class ColorMenu {
  constructor(overlay, cx, options) {
    this.overlay = overlay;
    this.options = options;
    this.at = 0;
    this.colors = false;
    this.colorAt = -1;
    this.focus = cx.focus_handle();
    this.focus.focus();
  }

  command(label, glyph, action, args) {
    const value = Object.values(args)[0];
    const binding = keys().find(b => b.section === "global" &&
      (b.action === action || b.action === action + ":" + value));
    return {
      label, glyph, separated: action.endsWith(".close"),
      hint: formatShortcut(binding?.keys, window()?.platform === "macos"),
      click: () => this.finish(() => action === "tab.new" || action === "pane.split"
        ? startTerminal(action, args) : run(action, args)),
    };
  }

  colorItem() {
    return { label: "Color", glyph: "circle-check", colors: true,
      click: () => { this.colors = !this.colors; this.colorAt = -1; } };
  }

  key(key, items, cx) {
    if (key === "escape") {
      if (!this.colors) return closeOverlay(this.overlay);
      this.colors = false; this.colorAt = -1;
    } else if (key === "up" || key === "down") {
      this.at = (this.at + (key === "down" ? 1 : -1) + items.length) % items.length;
      this.colorAt = -1;
    } else if (this.colors && (key === "left" || key === "right")) {
      this.colorAt = nextColor(this.colorAt, key, this.options.length);
    } else if (key === "enter") {
      if (this.colors && this.colorAt >= 0) this.chooseColor(this.options[this.colorAt][0]);
      else items[this.at]?.click();
    } else return;
    cx.stop_propagation(); cx.notify();
  }

  renderMenu(t, id, selected, fill) {
    const items = this.items();
    // The terminal popup has a fixed 306px budget, even for a kept helper.
    const rowHeight = items.length > 8 ? 28 : 31;
    return v_flex().id(id).track_focus(this.focus).w_full().p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => this.key(e.key, items, cx))
      .children(items.flatMap((item, i) => {
        const row = h_flex().id("item-" + i).h(rowHeight).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.at, el => el.bg(t.selected))
          .hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => { this.at = i; item.click(); cx.notify(); })
          .child(icon(item.glyph, 14).text_color(t.muted)).child(div().flex_1().min_w(0).truncate().child(item.label))
          .when(Boolean(item.hint), el => el.child(div().text_size(11).text_color(t.dim).child(item.hint)))
          .when(item.colors, el => el.child(icon(this.colors ? "chevron-down" : "chevron-right", 11).text_color(t.dim)));
        if (item.separated) return [div().h(1).mx(7).my(4).bg(t.border), row];
        if (!item.colors || !this.colors) return [row];
        return [row, swatches(t, this, this.options, selected, fill)];
      }));
  }
}

export class TerminalColorMenu extends ColorMenu {
  constructor({ tab, target, overlay, expanded }, cx) {
    super(overlay, cx, terminalOptions);
    this.tab = tab;
    this.target = target;
    this.address = target.terminal;
    // A helper, a layout block or a window need not have a pane of its own.
    this.pane = panes().find(p => p.pane === target.pane && p.terminal === this.address)?.pane;
    if (tab === "pane" && /^t[0-9a-z]+$/i.test(this.address))
      this.selection = selectionKey(terminals().find(t => t.address === this.address));
    this.colors = tab === "session" && (expanded || !this.pane);
    if (this.colors && this.pane) this.at = 1;
  }

  finish(action) {
    closeOverlay(this.overlay);
    if (this.pane && !panes().some(p => p.pane === this.pane && p.terminal === this.address)) return;
    if (this.tab === "tab" && !panes().some(p => p.tab === this.target.id && p.terminal === this.address)) return;
    action();
  }

  addToAgent() {
    const term = terminals().find(t => t.address === this.address);
    let result;
    if (this.selection && this.selection === selectionKey(term)) {
      try { result = selectedText(this.address, term.selection); }
      catch { /* The terminal view may have detached. */ }
    }
    if (!result?.text) return notify({ level: "warning", title: result?.error || "Selection changed. Select the text again." });
    const name = panes().find(p => p.pane === this.pane && p.terminal === this.address)?.name;
    const label = (name || "Terminal") + " · " + this.address;
    const source = name ? "Terminal · " + label : label;
    openOverlay({ mod: "loopy-sessions", kind: "dialog", width: 520, modal: true,
      props: { agentMessage: { attachments: [{ label, source, text: result.text }] } } });
  }

  items() {
    if (this.tab === "tab") {
      const { id, space } = this.target;
      return [
        this.command("Rename", "square-pen", "tab.rename", { id }),
        this.colorItem(),
        this.command("New tab", "plus", "tab.new", { space }),
        this.command("Close", "x", "tab.close", { id }),
      ];
    }
    const pane = this.pane, terminal = this.address;
    const rows = [];
    if (this.selection) rows.push({ label: "Add to Agent…", glyph: "plus",
      click: () => this.finish(() => this.addToAgent()) });
    if (pane) rows.push(this.command("Rename", "square-pen", "pane.rename", { pane }));
    rows.push(this.colorItem());
    if (this.tab !== "pane") return rows;

    // Keep Herdr's terminal-body actions, including Shift+right-click and
    // returning a kept sub-agent to its parent.
    if (pane) rows.push(
      this.command("Split right", "panel-right", "pane.split", { direction: "right", pane }),
      this.command("Split down", "panel-bottom", "pane.split", { direction: "down", pane }),
      this.command("Zoom", "square", "pane.zoom", { pane }),
    );
    const all = terminals(), term = all.find(t => t.address === terminal);
    if (term) {
      const toProgram = term.labels?.["herdr.right-click"] === "program";
      rows.push(this.command(toProgram ? "Use Herdr right-click menu" : "Send right-clicks to pane",
        "terminal", "terminal.right_click", { terminal, to: toProgram ? "menu" : "program" }));
      const parent = term.parent && all.find(t => t.address === term.parent);
      if (parent) rows.push(this.command("Send back to " + (parent.name || parent.address),
        "terminal", "terminal.park", { terminal }));
    }
    if (pane) rows.push(this.command("Close pane", "x", "pane.close", { pane }));
    return rows;
  }

  chooseColor(token) {
    closeOverlay(this.overlay);
    const live = new Set([
      ...panes().map(p => p.terminal), ...agents().map(a => a.address),
      ...terminals().filter(term => term.state === "live").map(term => term.address),
    ]);
    if (!live.has(this.address)) return;
    const { key, saved } = terminalColors({});
    const updated = { ...saved };
    // Prune closed sessions on this machine only. A different machine may
    // simply be disconnected. Never key a choice by tab or program name.
    const machine = id => id.slice(0, id.lastIndexOf("/") + 1);
    for (const id of Object.keys(updated)) {
      if (machine(id) === machine(this.address) && !live.has(id)) delete updated[id];
    }
    if (token === null) delete updated[this.address];
    else updated[this.address] = token;
    setShared(key, updated);
  }

  render(t) {
    const { saved, ink } = terminalColors(t);
    return this.renderMenu(t, "terminal-color-menu", saved[this.address], ink);
  }
}

export class ProjectMenu extends ColorMenu {
  constructor({ projectMenu, overlay, cwd, machine }, cx) {
    super(overlay, cx, PALETTE);
    this.project = projectMenu;
    this.cwd = !machine && cwd;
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
    const local = () => spaces().find(s => s.id === id && !s.machine);
    const attach = () => this.finish(() => {
      const space = local();
      if (!space) return;
      const root = space.folder || this.repo?.top || this.cwd;
      if (!root) return;
      const name = space.name || this.project.name;
      const item = { label: name, source: "Project · " + name + " · " + root };
      openOverlay({ mod: "loopy-sessions", kind: "dialog", width: 520, modal: true,
        props: { agentMessage: { attachments: [item] } } });
    });
    const tree = (label, action) => ({ label, glyph: "git-branch", click: () => this.finish(() =>
      openOverlay({ mod: "worktree", kind: "dialog", width: action === "open" ? 560 : 440,
        height: action === "open" ? 480 : 260, props: { space: id, action } })) });
    return [
      this.command("Rename", "square-pen", "space.rename", { id }),
      { label: "Change Icon…", glyph: "layers", click: () => this.finish(() => openIcons(this.project)) },
      this.colorItem(),
      ...(this.cwd && local() ? [{ label: "Add to Agent…", glyph: "plus", click: attach }] : []),
      ...(this.repo ? [tree("New worktree", "new"), tree("Open worktree", "open")] : []),
      ...(this.repo?.linked ? [tree("Remove worktree", "remove")] : []),
      this.command("Close", "x", "space.close", { id }),
    ];
  }

  render(t) {
    const selected = shared("space.colors")?.[this.project.id] ?? PALETTE[0][0];
    return this.renderMenu(t, "project-menu", selected, token => markFill(t, token));
  }
}
