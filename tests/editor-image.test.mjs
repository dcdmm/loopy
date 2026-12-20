import test from "node:test";
import assert from "node:assert/strict";
import * as mediaZoom from "../mods/file-editor/media-zoom.mjs";
import { events, functionsFrom, view } from "./mod-view.mjs";

const source = name => new URL(`../mods/${name}.js`, import.meta.url);

// Use the Files click handler and its shared-state handoff to the real editor.
// Control when decoding finishes without invoking a desktop renderer.
function fixture(decode = () => {}, platform = "linux") {
  const { cx, settle } = events();
  cx.timer.after = () => ({ cancel() {} }); // No real focus or timeout timers.
  cx.stop_propagation = () => {};
  const shared = new Map(), discarded = [], textIO = [];
  let now = 1000;
  const host = {
    app: () => ({ platform }),
    Date: { now: () => ++now },
    focused: () => ({ pane: "editor", tab: "tab" }),
    panes: () => [{ mod: "file-editor", pane: "editor", tab: "tab" }],
    shared: key => shared.get(key), setShared: (key, value) => shared.set(key, value),
    run() {}, checking: () => false, localStorage: { setItem() {} },
    readTextFile: path => { textIO.push(["read", path]); return "<svg/>"; },
    writeTextFile: path => textIO.push(["write", path]),
    edit: functionsFrom(source("file-editor/edit"), {}, ["indent", "sourceUrls"]), settings: () => ({}), theme: () => ({}),
    EditorState: { new: () => ({ on() {}, focus() {} }) },
  };
  const ops = functionsFrom(source("file-explorer/ops"), host, ["openPane", "under", "base"]);
  const files = view(source("file-explorer/main"), { ...host, ops });
  files.root = "/project";
  const previews = {
    ...functionsFrom(source("file-editor/preview"), {}, ["format", "binary", "textInfo", "svgDimensions"]),
    readTextPreview: async (kind, path) => ({ kind, asset: "data" + path }),
    stamp: async path => ({ key: path, size: 2048 }),
    async readMedia(path, on, kind, info, previous) {
      if (previous) return previous;
      await decode(path);
      const stamp = info ?? { key: "first-load", size: 2048 };
      return { path, kind, info: stamp, key: stamp.key, asset: "data" + path, dir: "cache" + path, width: 1200, height: 800 };
    },
    discard(dir) { if (dir) discarded.push(dir); },
  };
  const editor = view(source("file-editor/main"), { ...host, previews, mediaZoom });
  const side = { find: { open: false }, mediaSize: { width: 624, height: 424 } };
  Object.assign(editor, {
    editor: "editor", tab: "tab", seen: { open: 0, moved: 0 }, serial: 0, docs: [],
    cur: side, sides: [side], handle: { focus() {} },
  });
  async function click(path, count = 1) {
    files.drag = { path };
    files.release(cx, path, count);
    editor.requests(cx);
    await cx.sleep(0); // Allow the request to start even if an earlier decode is still pending.
    return editor.doc();
  }
  return { editor, cx, click, settle, discarded, textIO };
}

test("a late image cannot replace a newer preview or its double-clicked tab", async () => {
  const slow = Promise.withResolvers();
  const { click, editor, settle, discarded } = fixture(path => path.endsWith("slow.png") ? slow.promise : null);
  const first = await click("slow.png");
  assert.equal(first.temporary, true);
  const second = await click("截图 2.JPEG");
  assert.equal(editor.docs.length, 1);
  assert.equal(second.temporary, true);
  assert.equal(second.media.path, "/project/截图 2.JPEG");
  assert.equal(await click("截图 2.JPEG", 2), second);
  assert.equal(second.temporary, false);
  slow.resolve();
  await settle();
  assert.equal(editor.doc(), second);
  assert.equal(second.media.asset, "data/project/截图 2.JPEG");
  assert.deepEqual(discarded, ["cache/project/slow.png"]);
  await click("next.webp");
  await settle();
  assert.equal(editor.docs.length, 2);
  assert.ok(editor.docs.includes(second));
  await editor.close();
  assert.deepEqual(discarded, ["cache/project/slow.png", "cache/project/截图 2.JPEG", "cache/project/next.webp"]);
});

test("closing the pane discards a pending image when it finishes", async () => {
  const slow = Promise.withResolvers();
  const { click, editor, settle, discarded } = fixture(() => slow.promise, "windows");
  const doc = await click("slow.png");
  await editor.close();
  slow.resolve();
  await settle();
  assert.equal(doc.media, null);
  assert.deepEqual(discarded, ["cache/project/slow.png"]);
});

test("image zoom and save stay out of the text editor, and closing releases the preview", async () => {
  const { click, editor, cx, settle, discarded, textIO } = fixture(undefined, "windows");
  const doc = await click("photo.png");
  await settle();
  assert.equal(doc.kind, "image");
  assert.equal(doc.info.key, "first-load");
  assert.equal(doc.state, null);
  editor.command("zoom-actual", cx);
  assert.equal(doc.mediaView.scale, 1);
  editor.previewKey({ key: "+" }, cx);
  assert.ok(doc.mediaView.scale > 1);
  editor.previewKey({ key: "0" }, cx);
  assert.equal(doc.mediaView.mode, "fit");
  editor.command("save", cx);
  editor.command("close", cx);
  await settle();
  assert.deepEqual(textIO, []);
  assert.equal(editor.docs.length, 0);
  assert.deepEqual(discarded, ["cache/project/photo.png"]);
});

test("SVG opens as an image from Files but retains the Edit button and source navigation", async () => {
  const { click, editor, cx, settle } = fixture();
  editor.head = () => {};
  const svg = await click("icon.svg");
  await settle();
  assert.equal(svg.error, null);
  assert.equal(svg.preview, true);
  assert.equal(svg.media.asset, "data/project/icon.svg");
  editor.command("preview", cx);
  assert.equal(svg.preview, false);
  editor.load({ path: "/project/hit.svg", select: { line: 2 } }, cx);
  await settle();
  assert.equal(editor.doc().preview, false);
});
