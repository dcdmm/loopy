import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { functionsFrom } from "./mod-view.mjs";
import * as review from "../mods/git-diff/review.js";
import { language, spans } from "../mods/git-diff/syntax.js";

const json = file => JSON.parse(readFileSync(new URL("../" + file, import.meta.url), "utf8"));
const layout = json("layouts/loopy.json");
const palette = json(`themes/${layout.theme.dark}.json`);
const { ansi, colors, ...base } = palette;
const terminal = { ...base, ...Object.fromEntries(ansi.map((c, i) => ["ansi" + i, c])) };
const theme = { ...terminal, ...colors };
// Herdr resolves the active layout's terminal settings before passing them to mods.
const font = layout.options.loopy_font.set.on.root;
const settings = { theme: layout.theme.dark, font_size: font.font_size, font_family: font.font };
const load = (path, names) => functionsFrom(new URL("../mods/" + path + ".js", import.meta.url),
  { View: class {}, settings: () => settings, review }, names);
const { textSize, editorColors, editorSyntax } = load("file-editor/main", ["textSize", "editorColors", "editorSyntax"]);
const { reviewColors } = load("git-diff/main", ["reviewColors"]);
const { tint } = load("git-diff/graph-view", ["tint"]);

test("Loopy uses a complete Monokai dark palette and retains the light layout", () => {
  assert.deepEqual(layout.theme, { dark: "loopy-monokai", light: "paper" });
  assert.equal(ansi.length, 16);
  for (const color of Object.values(theme)) assert.match(color, /^#[0-9a-f]{6}$/i);
  assert.equal(terminal.background, "#252420");
  assert.equal(terminal.foreground, "#cecdcd");
  assert.equal(theme.foreground, "#dededa");
  assert.equal(theme.chrome, "#272822");
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => tint(theme, i)),
    ["#ff6f04", "#f30694", "#f1cb09", "#03ef52", "#87cefa", "#ff6f04"]);
});

test("the terminal and active tab stay darker than the top bar, activity bar and tools at every pane spacing", () => {
  const find = (node, id) => node.id === id ? node : node.children?.map(child => find(child, id)).find(Boolean);
  const sidebar = find(layout, "sidebar"), sheet = find(layout, "sheet"), rail = find(layout, "activity");
  assert.equal(theme[layout.background], theme.tab_strip);
  assert.equal(theme.tab_strip, theme.chrome);
  assert.equal(theme[find(sidebar, "sidebar-top").background], theme.tab_strip);
  assert.equal(theme[sheet.background], theme.tab_active);
  assert.equal(theme.surface, "#34352f");
  for (const view of find(sidebar, "panel-body").children) {
    if (view.id !== "projects") assert.equal(view.content.props.bare, true, view.id);
    assert.equal(view.background, undefined, view.id);
  }
  for (const patch of [{}, ...Object.values(layout.options.pane_gaps.set)]) {
    assert.equal(theme[patch.sidebar?.background ?? sidebar.background], theme.chrome);
    assert.equal(theme[patch.activity?.background ?? rail.background], theme.chrome);
    assert.equal(patch.panel, undefined);
    for (const frame of find(sheet, "pane-frames").children) {
      const pane = { ...frame.content.pane, ...patch[frame.id]?.content?.pane };
      assert.equal(theme[pane.background], theme.background);
      assert.equal(pane.veil, 0);
      assert.deepEqual(pane.focus, { width: 1, color: "accent" });
      assert.equal(pane.focus_lone, false);
    }
  }
});

test("editor tabs and Git diffs share a background between the terminal and sidebars", () => {
  const editor = editorColors(theme);
  assert.equal(editor.background, "#252620");
  assert.equal(editor.tab_active, editor.background);
  assert.equal(reviewColors(theme).background, editor.background);
  assert.equal(theme.background, terminal.background);
  assert.equal(theme.tab_active, theme.background);
});

test("Loopy enables its private font by default and inherits Herdr's font when disabled", () => {
  const option = layout.options.loopy_font;
  assert.equal(option.kind, "switch");
  assert.equal(option.default, true);
  assert.deepEqual(font, {
    font: "Loopy Lark Plus SC", font_size: 14, font_weight: 400, font_weight_bold: 700,
  });
  assert.equal(option.set.off, undefined);
  for (const key of Object.keys(font)) {
    assert.equal(Object.hasOwn(layout, key), false, key);
  }
  assert.equal(textSize(), 15.4);
});

test("Loopy scroll choices change only the terminal multiplier and can inherit Herdr's setting", () => {
  const option = layout.options.loopy_scroll;
  assert.equal(option.kind, "choice");
  assert.equal(option.default, "one_third");
  assert.deepEqual(option.choices.map(c => c.label), ["1/3×", "2/3×", "0.9×", "Herdr"]);
  assert.deepEqual(option.choices.map(c => c.value), ["one_third", "two_thirds", "0.9", "inherit"]);
  // Three lines per notch should land on whole rows, even at host float precision.
  for (const [key, lines] of [[option.default, 1], ["two_thirds", 2]]) {
    assert.deepEqual(option.set[key], { root: { terminal_scroll_speed: lines / 3 } });
    assert.equal(Math.fround(3 * Math.fround(option.set[key].root.terminal_scroll_speed)), lines);
  }
  assert.deepEqual(option.set["0.9"], { root: { terminal_scroll_speed: 0.9 } });
  assert.deepEqual(Object.keys(option.set).sort(), ["0.9", "one_third", "two_thirds"]);
  assert.equal(layout.terminal_scroll_speed, undefined);
});

test("editor and diff share the personalized syntax colors without changing terminal ANSI", () => {
  const editor = editorSyntax(theme), diff = reviewColors(theme);
  for (const key of ["keyword", "string", "comment", "function", "type", "number", "constant"]) {
    assert.equal(diff.syntax[key], editor[key], key);
  }
  assert.equal(editor.comment, "#3ad900");
  assert.equal(editor.type, "#d0d710");
  assert.equal(diff.syntax.docstring, "#56acff");
  assert.equal(diff.insertWord, "#4b661680");
  assert.equal(diff.removeWord, "#90274a70");
  assert.equal(diff.deleted, "#f92672");
  assert.equal(theme.ansi1, "#c4265e");
});

test("a standard Herdr theme keeps its editor, diff and graph defaults", () => {
  const stock = { ...terminal, dim: "#777777", muted: "#aaaaaa" };
  assert.equal(editorColors(stock), stock);
  assert.equal(editorSyntax(stock).comment, stock.dim);
  assert.equal(editorSyntax(stock).keyword, stock.ansi5);
  const diff = reviewColors(stock);
  assert.equal(diff.background, stock.background);
  assert.equal(diff.syntax.comment, stock.muted);
  assert.equal(diff.syntax.constant, stock.ansi5);
  assert.equal(diff.syntax.function, stock.foreground);
  assert.equal(diff.insertWord, stock.ansi2 + "55");
  assert.equal(tint(stock, 1), stock.ansi5);
});

test("diff distinguishes declarations and standalone Python docstrings from regular strings", () => {
  const tones = (text, ext) => spans(text, language("sample." + ext)).map(s => s.tone);
  assert.deepEqual(tones("class Example:", "py"), ["keyword", "type"]);
  assert.deepEqual(tones('    """Search by name.""" # note', "py"), ["docstring", "comment"]);
  assert.ok(tones('value = """text"""', "py").every(tone => tone === "string"));
  assert.deepEqual(tones('const label = "class Example";', "js"), ["keyword", "string"]);
  assert.deepEqual(tones('export function find() { return false; }', "ts"),
    ["keyword", "keyword", "function", "keyword", "constant"]);
});
