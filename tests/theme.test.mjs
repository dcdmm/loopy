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
const settings = { theme: layout.theme.dark, font_size: layout.font_size, font_family: layout.font };
const load = (path, names) => functionsFrom(new URL("../mods/" + path + ".js", import.meta.url),
  { View: class {}, settings: () => settings, review }, names);
const { textSize, editorSyntax } = load("file-editor/main", ["textSize", "editorSyntax"]);
const { reviewColors } = load("git-diff/main", ["reviewColors"]);
const { tint } = load("git-diff/graph-view", ["tint"]);

test("Loopy uses a complete Monokai dark palette and retains the light layout", () => {
  assert.deepEqual(layout.theme, { dark: "loopy-monokai", light: "paper" });
  assert.equal(ansi.length, 16);
  for (const color of Object.values(theme)) assert.match(color, /^#[0-9a-f]{6}$/i);
  assert.equal(theme.background, "#272822");
  assert.equal(theme.chrome, "#1e1f1c");
  assert.equal(layout.font, "Inconsolata");
  assert.equal(layout.font_size, 15.8);
  // A different installed Inconsolata version can map the same glyph IDs
  // to unrelated characters when the terminal draws bold directory names.
  assert.equal(layout.font_weight, 400);
  assert.equal(layout.font_weight_bold, layout.font_weight);
  assert.equal(textSize(), 17.4);
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => tint(theme, i)),
    ["#ff6f04", "#f30694", "#f1cb09", "#03ef52", "#87cefa", "#ff6f04"]);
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
  assert.equal(editorSyntax(stock).comment, stock.dim);
  assert.equal(editorSyntax(stock).keyword, stock.ansi5);
  const diff = reviewColors(stock);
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
