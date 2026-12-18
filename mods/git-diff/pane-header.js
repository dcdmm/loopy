// Loopy's compact version of Herdr 0.1.21's sheet-pane header. Herdr supplies
// one header per pane, including the ones that already have a toolbar.
import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, run, theme, home } from "herdr";
import { openTerminalColors, terminalColors } from "./terminal-colors.js";

const integrated = p => p.mod === "file-editor" || p.mod === "git-diff";

export function paneFrame(all) {
  const zoomed = all.find(p => p.zoomed);
  return (zoomed ? integrated(zoomed) : all.some(integrated)) ? "integrated" : "main";
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

export default class PaneHeader {
  init(p) { this.pane = p.pane; }

  render() {
    const pane = this.pane, all = panes(), p = all.find(o => o.pane === pane);
    if (!p || integrated(p)) return div();

    // A terminal beside an editor still has split, zoom and close commands.
    // Reveal the controls only at its top edge to leave the first line visible.
    const edge = h_flex().id(`loopy-pane-${pane}`).w_full()
      .on_hover((on, cx) => { this.hovered = on; cx.notify(); });
    const here = all.filter(o => o.tab === p.tab);
    if (!this.hovered && paneFrame(here) === "integrated") return edge.h(6);

    const base = theme();
    const color = terminalColors(base).color(p.terminal);
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    // A program that sets no title leaves the terminal's address ("t16"): that isn't a name.
    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
    // Keep the contrast chosen for a full-screen program's own background.
    const tint = background ? null : color;
    const pic = icon(p.program, 14, tint ?? (p.focused ? t.foreground : t.dim));
    const st = p.status;
    const action = (icon, label, command, extra = {}) =>
      h_flex().id(`loopy-${icon}-${pane}`).size(24).flex_none().items_center().justify_center().rounded(5)
        .text_color(t.muted).cursor_pointer().tooltip(label).accessibility_label(label)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          const args = { pane, ...extra };
          if (command === "pane.split" && p.terminal) {
            // The Projects activity bar owns WSL detection and may reload independently.
            const launcher = globalThis[Symbol.for("loopy-projects.launcher")];
            if (typeof launcher?.split === "function") return launcher.split(args);
          }
          run(command, args);
        })
        .child(svg(`mods/pane/${icon}.svg`).size(14));
    const row = edge.h_full().px(12).gap(7).items_center().text_size(12.5)
      .when(!background, el => el.bg(t.background))
      .when(Boolean(background && color), el => el.relative()
        .child(div().absolute().left(3).top(6).bottom(6).w(3).rounded(2).bg(color)))
      .when(Boolean(p.terminal), el => el.on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation(); openTerminalColors(p.terminal, pane);
      }))
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(tint ?? (p.focused ? t.foreground : t.muted)).child(name))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
        .bg(t.accent + "24").text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(t.accent + "38")).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/pane/unzoom.svg").size(12))
        .child(`Zoomed · ${here.length} panes`)))
      .child(div().flex_1().truncate().text_color(t.dim).child(p.branch ? `${folder(p.cwd)} · ${p.branch}` : folder(p.cwd)))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)));
    if (!this.hovered) return row;
    return row
      .child(action("split-right", "Split right", "pane.split", { direction: "right" }))
      .child(action("split-down", "Split down", "pane.split", { direction: "down" }))
      .child(action(p.zoomed ? "unzoom" : "zoom", p.zoomed ? "Restore panes" : "Maximize pane", "pane.zoom"))
      .child(action("close", "Close pane", "pane.close"));
  }
}
