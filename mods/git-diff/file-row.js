// Keep filenames readable ahead of the less important directory in every Git list.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";

export function fileLabel(t, path, { grouped, viewed, size = 13, sidebar = false, duplicate = false } = {}) {
  const slash = path.lastIndexOf("/");
  const folder = !grouped && slash > 0 ? path.slice(0, slash) : "";
  return h_flex().min_w(0).flex_1().gap(6).items_center().overflow_hidden()
    .child(div().min_w(0).truncate().text_size(size).text_color(viewed ? t.muted : t.foreground)
      .when(sidebar, el => el.text_ellipsis_middle())
      .when(duplicate && Boolean(folder), el => el.max_w("55%"))
      .child(path.slice(slash + 1)))
    .when(Boolean(folder), el => el.child(div().min_w(0).flex_1().truncate().text_size(size - 1)
      .when(sidebar, item => item.text_ellipsis_start())
      .text_color(duplicate ? t.muted : t.git_secondary ?? t.dim).child(folder)));
}

export function lineCounts(t, { add, del }, size = 11.5) {
  return h_flex().flex_none().gap(5).items_center().text_size(size)
    .when(add > 0, e => e.child(div().text_color(t.git_added ?? t.ansi2).child("+" + add)))
    .when(del > 0, e => e.child(div().text_color(t.git_deleted ?? t.ansi1).child("−" + del)));
}
