// A per-conflict comparison above the editable result. The user can mix
// choices and edits without touching the file until Save & Stage.
import { div } from "gpui-kit";
import { h_flex, v_flex, Editor, EditorState } from "gpui-base";
import { theme, settings, closeOverlay, exec, readTextFile, writeTextFile, setShared, checking } from "herdr";
import { conflicts, markers, resolveBlock } from "./conflicts.js";
import { READ } from "./git.js";
import { safePath } from "./workflow.js";
import { guard } from "./git-guard.js";
import { sh } from "./sh.js";
import * as remote from "./remote.js";

export default class MergeEditor {
  init(p, cx) {
    this.req = p.mergeEditor;
    this.overlay = p.overlay;
    this.at = 0;
    this.blocks = [];
    this.handle = cx.focus_handle();
    this.handle.focus();
    const { root, on, path } = this.req;
    this.file = root + "/" + path;
    this.where = { cwd: root, on };
    this.git = args => exec("git", [...READ, "--literal-pathspecs", ...args], this.where);
    const font = settings().font_family;
    if (checking()) return;
    cx.spawn(async cx => {
      try {
        this.index = await this.snapshot();
        const text = this.original = await readTextFile(this.file, { on });
        if (typeof text !== "string" || text.includes("\0") || text.includes("\uFFFD") || text.length > 400000)
          throw Error("This file needs an external merge tool. Stage the result after resolving it.");
        this.editor = EditorState.new({ value: text, language: "txt", font_family: font, font_size: 14, soft_wrap: true });
        this.editor.on("change", (_, cx) => { this.scan(); cx.notify(); });
        this.scan();
        this.jump();
      } catch (err) { this.error = String(err.message ?? err); }
      cx.notify();
    });
  }

  close() { this.editor?.release(); }
  scan() {
    this.blocks = conflicts(this.editor.value());
    this.at = Math.max(0, Math.min(this.blocks.length - 1, this.at));
  }
  jump() {
    const start = this.blocks[this.at]?.start ?? 0;
    this.editor.set_selected_range({ start, end: start });
  }
  apply(side) {
    const text = this.editor.value(), block = conflicts(text)[this.at];
    if (!block) return;
    this.editor.set_value(resolveBlock(text, block, side));
    this.scan();
    this.jump();
  }
  async snapshot() {
    const { root, on, path, expect } = this.req;
    if (!safePath(path)) throw Error("Invalid merge path");
    const why = await guard(root, on, this.git, expect, false);
    if (why) throw Error(why);
    const index = await this.git(["ls-files", "--unmerged", "-z", "--", path]);
    const plain = await sh(["-c", 'test -f "$1" && ! test -L "$1"', "merge", "./" + path], this.where);
    if (index.code || !index.stdout || plain.code || index.stdout.split("\0").some(l => l && !/^100(644|755) /.test(l)))
      throw Error("Choose a regular unmerged file or resolve the path manually.");
    return index.stdout;
  }
  save(cx) {
    if (this.busy || !this.editor) return;
    const text = this.editor.value();
    if (markers(text)) return;
    this.busy = true;
    const { root, path, on } = this.req;
    cx.spawn(async cx => {
      try {
        if (this.index !== await this.snapshot()) throw Error("Conflict changed. Reopen the file.");
        if (text !== this.original) {
          if (on) await remote.write(this.file, on, text, this.original);
          else await writeTextFile(this.file, text, this.original);
          this.original = text;
        }
        if (this.index !== await this.snapshot() || text !== await readTextFile(this.file, { on }))
          throw Error("File changed. Review it before staging.");
        const added = await exec("git", ["--literal-pathspecs", "add", "--", path], this.where);
        if (added.code) throw Error(added.stderr.trim() || "Could not stage this file.");
        setShared("loopy-git.index-changed", { root, on, at: Date.now() });
        closeOverlay(this.overlay);
      } catch (err) { this.error = String(err.message ?? err); this.busy = false; cx.notify(); }
    });
  }
  render() {
    const t = theme(), block = this.blocks[this.at], n = this.blocks.length;
    const button = (name, action, off = false, primary = false) =>
      h_flex().id("merge-" + name).items_center().flex_none().px(10).h(28).rounded(5)
        .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
        .when(off || this.busy, e => e.opacity(0.5))
        .when(!off && !this.busy, e => e.cursor_pointer().hover(s => s.opacity(0.8)))
        .on_click((_, cx) => { if (!off && !this.busy) action(cx); cx.notify(); }).child(name);
    const side = (key, label, color) => v_flex().flex_1().flex_basis(0).min_w(0).min_h(0).bg(t.background)
      .child(h_flex().flex_none().h(34).px(8).items_center().bg(color + "20").text_color(color)
        .child(div().flex_1().child(label))
        .when(key !== "base", e => e.child(button("Accept " + label, () => this.apply(key)))))
      .child(div().id("merge-" + key).flex_1().min_h(0).overflow_y_scrollbar().p(9)
        .font_family(settings().font_family).text_size(13).child(block[key] || "(empty)"));
    const root = v_flex().id("merge-editor").size_full().min_h(0).p(12).gap(8).bg(t.chrome)
      .text_color(t.foreground).text_size(12.5).track_focus(this.handle)
      .child(h_flex().h(32).flex_none().gap(7).items_center()
        .child(div().flex_1().min_w(0).truncate().font_semibold().child("Merge   " + this.req.path))
        .child(div().text_color(t.muted).child(n ? `${this.at + 1} / ${n} unresolved` : "Result"))
        .child(button("Previous", () => { this.at--; this.jump(); }, this.at === 0))
        .child(button("Next", () => { this.at++; this.jump(); }, this.at + 1 >= n))
        .child(button("Accept Both", () => this.apply("both"), !block)));
    if (this.error) root.child(div().text_color(t.blocked).child(this.error));
    if (block) root.child(h_flex().flex_1().min_h(0).gap(2).items_stretch()
      .child(side("ours", "Current", t.git_added ?? t.ansi2))
      .when(block.base !== undefined, e => e.child(side("base", "Base", t.muted)))
      .child(side("theirs", "Incoming", t.accent)));
    if (this.editor) root.child(div().text_color(t.muted).child("Result  ·  Edit below, then save and stage"))
      .child(Editor.new(this.editor).flex_1().min_h(0).bg(t.background));
    return root.child(h_flex().h(34).flex_none().items_center().gap(8).justify_end()
      .when(Boolean(this.editor), e => e.child(button("Reset Preview", () => {
        this.editor.set_value(this.original); this.scan(); this.jump();
      })))
      .child(button("Cancel", () => closeOverlay(this.overlay)))
      .child(button("Save & Stage", cx => this.save(cx), !this.editor || markers(this.editor.value()), true)));
  }
}
