// Loopy's header, adapted from Herdr 0.1.21 sheet-side. The shipped
// search row hard-codes the Herdr logo and is restored on every restart.
import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { keys, layout, layoutOptions, run, setShared, shared, window } from "herdr";
import { formatShortcut } from "./shortcut.js";

const stop = (_event, cx) => cx.stop_propagation();

// The tab strip remembers the same per-layout width when it hides the bar.
function toggle(width, hide, mac) {
  const key = JSON.stringify(["sidebar.width", shared("layout")]);
  const resize = px => run("layout.resize", { id: "sidebar", px });
  if (width < 160) {
    const saved = shared(key);
    resize(saved >= 160 ? saved : 268);
    return;
  }
  setShared(key, width);
  if (hide) {
    run("layout.hide", { id: "sidebar" });
    run("layout.show", { id: "sheet-left-margin" });
  } else resize(mac ? 76 : 44);
}

export function sidebarHeader(t) {
  const width = layout()?.children?.find(n => n.id === "sidebar")?.size?.px ?? 268;
  const narrow = width < 160, hide = layoutOptions().sidebar_button === "hide";
  const win = window(), mac = win?.platform === "macos";
  const lights = mac && !win.fullscreen;
  const row = h_flex().size_full().items_center().pt(11);
  const control = h_flex().id("sheet-sidebar-toggle").size(26).flex_none().items_center().justify_center().rounded(7)
    .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
    .tooltip(narrow ? "Expand sidebar" : hide ? "Hide sidebar" : "Fold sidebar")
    .on_mouse_down("left", stop).on_click(() => toggle(width, hide, mac))
    .child(svg("mods/workspace-chrome/sidebar.svg").size(15));
  if (narrow) return row.justify_center().when(!lights || win.titlebar !== "none", el => el.child(control));
  if (lights) return row.pr(8).justify_end().child(control);

  const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
  const search = h_flex().id("sheet-search").h(28).flex_1().min_w(0).items_center().px(6).gap(6).rounded(7)
    .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
    .on_mouse_down("left", stop).on_click(() => run("app.palette"))
    .child(image("mods/loopy-projects/loopy.png").size(24).flex_none())
    .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
    .when(Boolean(hint) && width >= 210, el => el.child(div().flex_none().text_size(11).child(hint)));
  return row.pl(10).pr(8).gap(3).child(search).child(control);
}
