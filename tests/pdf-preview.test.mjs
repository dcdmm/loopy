import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";
import { hostPath } from "../mods/file-editor/windows-image.js";
import { ImageCache } from "../mods/file-editor/image-cache.js";

const documents = new URL("../mods/file-editor/documents.js", import.meta.url);
const previews = new URL("../mods/file-editor/preview.js", import.meta.url);
const home = "C:/Users/Loopy's 资料/.config/herdr-app";
const exe = "loopy/pdf/loopy-pdf.exe", guest = "/mnt/c/Users/Loopy's 资料/.config/herdr-app";
const digest = "ab".repeat(32);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = code => ({ code, stdout: "", stderr: "" });
const first = page => "10 " + Math.min(10, page) + " 1273 1800\r\n";

function fixture({ wsl = null, platform = "windows", override = () => {} } = {}) {
  const calls = [], removed = [], files = new Set();
  const tool = wsl ? guest + "/" + exe : hostPath(home + "/" + exe);
  const host = {
    appHome: () => home, app: () => ({ platform }), settings: () => ({ wsl }), hostPath, ImageCache,
    readFile: async path => {
      assert.equal(path, home + "/.loopy-files.json");
      return JSON.stringify({ files: { [exe]: digest } });
    },
    mkdir: async () => {}, rmdir: async () => {}, readdir: async () => ["file.pdf", ...files],
    unlink: async path => removed.push(path),
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const reply = override(cmd, args, tool);
      if (reply) return reply;
      if (cmd === "wslpath") return ok(args[1].replaceAll("\\", "/").replace(home, guest) + "\n");
      if (cmd === "sh" && args[2] === "preview-stat") return ok("123 345");
      if (cmd === "sh" && args[2] === "loopy-pdf-copy") return ok("123 345\n" + (args[7] ? first(args[10]) : ""));
      if (cmd === "sh" && args[2] === "loopy-pdf-check") return ok(tool);
      if (cmd === "certutil.exe") return ok("SHA256 哈希\r\n" + digest.toUpperCase() + "\r\n完成\r\n");
      if (cmd === "powershell.exe" && args.at(-1).includes("Get-FileHash")) return ok(digest.toUpperCase() + "\r\n");
      if (cmd === tool) {
        if (args[0] === "--snapshot") return ok("123 345");
        if (args[0] === "--open") return ok((args.length === 5 ? "123 345\r\n" : "") + first(args[2]));
        if (args[0] === "--thumbs") return ok("113 160\r\n".repeat((args.length - 2) / 2));
        if (args.length === 4) return ok(args[2] === "160" ? "113 160" : "1273 1800");
      }
      return fail(127);
    },
  };
  const docs = functionsFrom(documents, host,
    ["documentPreview", "nativePdfSnapshot", "openLocalPdf", "renderThumbnails", "renderPage", "forgetTools"]);
  const preview = functionsFrom(previews, { ...host, ...docs },
    ["stamp", "readMedia", "pageImage", "discard", "binary", "releaseMedia", "removePage"]);
  return { ...preview, ...docs, tool, calls, removed, files };
}

for (const wsl of [null, "Ubuntu-22.04"]) {
  test((wsl || "Windows") + " uses the managed Windows helper for pages and thumbnails", async () => {
    const p = fixture({ wsl });
    const path = (wsl ? "/work/" : "C:/Work/") + "资料 ' $() [1].PDF";
    const m = await p.readMedia(path, null, "pdf", undefined, null, 1);
    assert.deepEqual([m.renderer, m.pages, m.page, m.width, m.height], ["pdfium", 10, 1, 1273, 1800]);
    assert.ok(m.asset.startsWith("data/file-editor-preview/"));
    assert.equal(m.source, m.dir + "/file.pdf");
    assert.equal(m.info.key, "123 345");
    assert.equal(m.cache.get(1).asset, m.asset);
    assert.equal(p.calls.length, 2, "verification and a single opening request");
    const open = ["--open", hostPath(m.source), "1", hostPath(m.file)];
    if (wsl) {
      const copy = p.calls.find(c => c.args[2] === "loopy-pdf-copy");
      assert.deepEqual(Array.from(copy.args.slice(3)), [path, hostPath(m.source), "", "52428800", p.tool, ...open]);
      assert.ok(!copy.args[1].includes(path));
      assert.ok(!p.calls.some(c => c.cmd === "powershell.exe"));
      assert.deepEqual(Array.from(p.calls[0].args.slice(2)), ["loopy-pdf-check", hostPath(home + "/" + exe), digest]);
    } else {
      assert.equal(p.calls[0].cmd, "certutil.exe");
      assert.deepEqual(Array.from(p.calls[0].args), ["-hashfile", p.tool, "SHA256"]);
      assert.deepEqual(Array.from(p.calls[1].args), [...open, hostPath(path)]);
    }
    const stamp = await p.stamp(path, null);
    assert.equal(stamp.key, m.key);
    assert.ok(!p.calls.some(c => ["pdfinfo", "mutool", "pdftoppm"].includes(c.cmd)));
    assert.ok(p.calls.every(c => c.opts.timeout > 0 && !c.opts.on));
    const last = await p.readMedia(path, null, "pdf", stamp, m, 999);
    assert.equal(last.page, 10);
    const [thumb, same] = await Promise.all([p.pageImage(last, 10, true), p.pageImage(last, 10, true)]);
    assert.equal(thumb, same);
    assert.deepEqual([thumb.width, thumb.height], [113, 160]);
    const render = p.calls.filter(c => c.cmd === p.tool && c.args.length === 4);
    assert.deepEqual(render.map(c => Array.from(c.args.slice(1, 3))), [["10", "1800"], ["10", "160"]]);
    assert.equal(render[1].args[0], hostPath(m.source));
    assert.equal(render[1].args[3], hostPath(thumb.file));
    const count = p.calls.length;
    assert.equal((await p.readMedia(path, null, "pdf", stamp, last, 1)).asset, m.asset);
    assert.equal(p.calls.length, count);
  });

  test((wsl || "Windows") + " reopens unchanged PNGs after deleting and revalidating the PDF copy", async () => {
    const p = fixture({ wsl });
    const path = wsl ? "/work/file.pdf" : "C:/Work/file.pdf";
    const media = await p.readMedia(path, null, "pdf");
    const thumb = await p.pageImage(media, 1, true);
    for (const item of media.cache.values()) p.files.add(item.file.split("/").pop());
    await p.releaseMedia(media);
    assert.deepEqual(p.removed, [media.source]);
    p.calls.length = 0;
    const again = await p.readMedia(path, null, "pdf");
    assert.equal(again.asset, media.asset);
    assert.equal(again.cache.get(-1), thumb);
    assert.equal(p.calls.length, 1);
    const args = p.calls[0].args;
    if (wsl) assert.deepEqual([args[2], args[7]], ["loopy-pdf-copy", ""]);
    else assert.deepEqual(Array.from(args), ["--snapshot", hostPath(path), hostPath(media.source)]);
    await p.releaseMedia(again);
    p.files.clear();
    const repaired = await p.readMedia(path, null, "pdf");
    assert.notEqual(repaired.asset, media.asset);
    await p.releaseMedia(repaired);
    p.files.add("file.pdf.png");
    const forced = await p.readMedia(path, null, "pdf", undefined, null, 1, true);
    assert.notEqual(forced.asset, repaired.asset);
  });
}

test("a modified PDF cannot reuse old pages, even if the size stays the same", async () => {
  let version = "123 345";
  const p = fixture({ override(cmd, args) {
    if (args[0] === "--snapshot") return ok(version);
    if (args[0] === "--open") return ok(version + "\n" + first(args[2]));
  } });
  const load = () => p.readMedia("C:/doc.pdf", null, "pdf");
  const previous = await load();
  p.files.add("file.pdf.png");
  await p.releaseMedia(previous);
  version = "123 346";
  const current = await load();
  assert.notEqual(current.asset, previous.asset);
  assert.equal(current.key, version);
  assert.ok(p.removed.includes(previous.file));
});

test("incomplete previews and sets of pages over the shared 32 MiB limit are not retained", async () => {
  for (const pending of [false, true]) {
    const p = fixture();
    const load = () => p.readMedia("C:/doc.pdf", null, "pdf");
    const m = await load();
    if (pending) m.cache.set(-1, Promise.resolve({}));
    else for (const page of [2, 3, 4]) await p.pageImage(m, page);
    for (const tile of m.cache.values()) if (tile.file) p.files.add(tile.file.split("/").pop());
    await p.releaseMedia(m);
    const next = await load();
    assert.notEqual(next.dir, m.dir);
    assert.ok(p.removed.includes(m.file));
  }
});

test("first-open copy errors stop without attempting a second renderer", async () => {
  for (const wsl of [null, "Ubuntu"]) for (const [code, message] of [[19, /50 MiB/], [20, /no longer/]]) {
    const p = fixture({ wsl, override(cmd, args) {
      if (args[0] === "--open" || args[2] === "loopy-pdf-copy") return fail(code);
    } });
    await assert.rejects(p.readMedia(wsl ? "/a.pdf" : "C:/a.pdf", null, "pdf"), message);
    assert.equal(p.calls.length, 2);
    assert.ok(p.removed.some(file => file.endsWith("/file.pdf")));
  }
});

test("the editor opens without a separate stat and batches visible thumbnails after the first page", async () => {
  const p = fixture({ wsl: "Ubuntu" });
  const { cx, settle } = events();
  const editor = view(new URL("../mods/file-editor/main.js", import.meta.url), {
    previews: p, app: () => ({ platform: "windows" }),
  });
  const d = { id: "pdf", side: { active: "pdf" }, kind: "pdf", path: "/work/file.pdf", page: 42 };
  editor.docs = [d];
  editor.refreshPreview(d, cx);
  await settle();
  assert.equal(d.page, 10);
  assert.equal(d.info.key, "123 345");
  assert.deepEqual(p.calls.map(c => c.args[2]), ["loopy-pdf-check", "loopy-pdf-copy"]);
  editor.requestPages(d, [10, 9, -3, -4, -5, -6, -7, -8, -9, -10], cx);
  await settle();
  assert.deepEqual(p.calls.slice(2).map(c => c.args[0]), [hostPath(d.media.source), "--thumbs", "--thumbs"]);
  assert.deepEqual(p.calls.slice(3).map(c => c.args.length), [14, 6]);
  for (let n = 3; n <= 10; n++) assert.equal(d.media.cache.get(-n).height, 160);
});

test("thumbnail jobs share their slots and isolate a broken page", async () => {
  const p = fixture({ override(cmd, args) {
    if (args[0] === "--thumbs") return ok("113 160\n0 0\n160 100\n");
  } });
  const m = await p.readMedia("C:/source.pdf", null, "pdf");
  m.wanted = [1, -1, -2, -3];
  const [one, two, three] = await Promise.all([1, 2, 3].map(n => p.pageImage(m, n, true)));
  assert.equal(one.height, 160);
  assert.equal(two.failed, true);
  assert.equal(three.width, 160);
  assert.equal(p.calls.filter(c => c.args[0] === "--thumbs").length, 1);
  assert.equal(p.removed.length, 1);
  assert.equal(m.cache.get(1).height, 1800);
});

test("native hash fallback handles localized output without accepting a mismatched digest", async () => {
  const p = fixture({ override(cmd) { if (cmd === "certutil.exe") return fail(1); } });
  await p.readMedia("C:/source.pdf", null, "pdf");
  assert.match(p.calls.find(c => c.cmd === "powershell.exe").args.at(-1), /Loopy''s 资料/);
  const bad = fixture({ override(cmd) { if (cmd === "certutil.exe") return ok("00".repeat(32)); } });
  assert.equal(await bad.nativePdfSnapshot("C:/source.pdf"), undefined);
  assert.equal(bad.calls.length, 1);
});

test("WSL passes Linux paths to the Poppler fallback if the helper is unverified", async () => {
  const p = fixture({ wsl: "Ubuntu", override(cmd, args) {
    if (args[2] === "loopy-pdf-check") return fail(1);
    if (cmd === "pdfinfo") return ok("Pages: 4\n");
    if (cmd === "pdftoppm") return ok();
  } });
  const dir = home + "/data/preview";
  const m = await p.documentPreview("pdf", dir, dir + "/file.pdf", info => ({ ...info, dir }));
  assert.equal(m.renderer, "poppler");
  assert.equal(m.source, guest + "/data/preview/file.pdf");
  await p.renderPage(m, 2, dir + "/page-2", 1800);
  const args = p.calls.at(-1).args;
  assert.deepEqual(Array.from(args.slice(-2)), [m.source, guest + "/data/preview/page-2"]);
  assert.ok(!p.calls.some(c => c.cmd === p.tool));
});

test("a failed first page can use MuPDF, and non-Windows hosts skip the helper", async () => {
  for (const platform of ["windows", "linux", "macos"]) {
    const p = fixture({ platform, override(cmd) { if (cmd === "mutool") return ok("2"); } });
    const tried = [];
    const result = await p.documentPreview("pdf", "cache", "cache/file.pdf", info => {
      tried.push(info.renderer);
      if (info.renderer === "pdfium") throw Error("first page failed");
      return info;
    });
    assert.deepEqual(tried, platform === "windows" ? ["pdfium", "mutool"] : ["mutool"]);
    assert.equal(result.pages, 2);
    if (platform !== "windows") assert.deepEqual(p.calls.map(c => c.cmd), ["pdfinfo", "mutool"]);
  }
});

test("unchanged size with a new version, invalid documents and protected files leave no staged copy", async () => {
  for (const [error, message] of [[17, /changed/], [12, /protected/], [13, /damaged/]]) {
    const p = fixture({ override(cmd, args, tool) {
      if (cmd !== tool) return;
      if (args[0] === "--open") return error === 17 ? ok("123 346\n" + first(1)) : { ...fail(error), stdout: "123 345\n" };
    } });
    await assert.rejects(p.readMedia("C:/source.pdf", null, "pdf", { key: "123 345", size: 123 }), message);
    assert.ok(p.removed.some(path => path.endsWith("/file.pdf")));
    if (error === 17) assert.ok(!p.calls.some(c => c.cmd === "pdfinfo"));
  }
});

test("WSL refuses a changed source and oversized files before rendering", async () => {
  const p = fixture({ wsl: "Ubuntu", override(cmd, args) {
    if (args[2] === "loopy-pdf-copy") return fail(17);
  } });
  const load = size => p.readMedia("/project/test.pdf", null, "pdf", { key: "123 345", size });
  await assert.rejects(load(50 * 1024 * 1024 + 1), /50 MiB/);
  assert.equal(p.calls.length, 0);
  await assert.rejects(load(123), /changed/);
  assert.deepEqual(p.calls.map(c => c.args[2]), ["loopy-pdf-check", "loopy-pdf-copy"]);
});

test("a rejected Windows snapshot is never retried with an unbounded copy", async () => {
  const p = fixture({ override(cmd, args) { if (args[0] === "--open") return fail(10); } });
  await assert.rejects(p.readMedia("C:/large.pdf", null, "pdf", { key: "123 345", size: 123 }), /preview copy/);
  assert.equal(p.calls.filter(c => c.cmd === p.tool).length, 1);
  assert.ok(!p.calls.some(c => c.args.at(-1).includes("Copy-Item")));
});

test("jumping to a cached strip releases old pages without scheduling a new render", async () => {
  const { cx, settle } = events();
  const removed = [];
  const editor = view(new URL("../mods/file-editor/main.js", import.meta.url), {
    previews: { removePage: file => removed.push(file), pageImage: () => assert.fail("already cached") },
  });
  const entries = [1, 2, 3, 4, 5, -1, -25].map(k => [k, { asset: "page" + k, file: k }]);
  const doc = { id: "pdf", side: { active: "pdf" }, page: 4,
    media: { page: 4, wanted: [1, 2], cache: new Map(entries) } };
  editor.docs = [doc];
  editor.requestPages(doc, [3, 4, 5, -1], cx);
  await settle();
  assert.deepEqual(removed, [1, 2, -25]);
  assert.deepEqual([...doc.media.cache.keys()], [3, 4, 5, -1]);
});
