// File links, Quick Open and text search all use the editor belonging to the
// originating Herdr tab. Never substitute another tab after an async lookup.
import { focused, panes, run, setShared } from "herdr";

const EDITOR = "file-editor";

export function position(line, column) {
  if (!Number.isSafeInteger(line) || line < 1) return null;
  const offset = Number.isSafeInteger(column) && column > 0 ? column - 1 : 0;
  return { line, start: offset, end: offset };
}

export function openEditor(source, path, on, select) {
  if (!source?.tab || !path || focused()?.tab !== source.tab) return false;
  const tab = source.tab, here = panes().filter(p => p.tab === tab);
  const editor = here.find(p => p.mod === EDITOR);
  const beside = source.pane ? here.find(p => p.pane === source.pane) : here[0];
  if (!editor && !beside) return false;
  setShared("file-editor.open", { tab, path, on: on ?? null, at: Date.now(), select });
  if (editor) run("pane.focus", { pane: editor.pane });
  else run("pane.split", { pane: beside.pane, direction: "right", mod: EDITOR, props: { tab } });
  return true;
}
