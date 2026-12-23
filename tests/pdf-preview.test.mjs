import test from "node:test";
import assert from "node:assert/strict";
import { events, functionsFrom, view } from "./mod-view.mjs";
import { hostPath } from "../mods/file-editor/windows-image.js";

const documents = new URL("../mods/file-editor/documents.js", import.meta.url);
const previews = new URL("../mods/file-editor/preview.js", import.meta.url);
const home = "C:/Users/Loopy's 资料/.config/herdr-app";
const exe = "loopy/pdf/loopy-pdf.exe", guest = "/mnt/c/Users/Loopy's 资料/.config/herdr-app";
const digest = "ab".repeat(32);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = code => ({ code, stdout: "", stderr: "" });

function fixture({ wsl = null, platform = "windows", override = () => {} } = {}) {
  const calls = [], removed = [];
  const tool = wsl ? guest + "/" + exe : hostPath(home + "/" + exe);
  const host = {
    appHome: () => home, app: () => ({ platform }), settings: () => ({ wsl }), hostPath,
    readFile: async path => {
      assert.equal(path, home + "/.loopy-files.json");
      return JSON.stringify({ files: { [exe]: digest } });
    },
    mkdir: async () => {}, rmdir: async () => {}, readdir: async () => ["file.pdf"],
    unlink: async path => removed.push(path),
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const reply = override(cmd, args, tool);
      if (reply) return reply;
      if (cmd === "wslpath") return ok(args[1].replaceAll("\\", "/").replace(home, guest) + "\n");
      if (cmd === "sh" && args[2] === "preview-stat") return ok("123 345");
      if (cmd === "sh" && args[2] === "loopy-pdf-copy") return ok();
      if (cmd === "sh" && args[2] === "loopy-pdf-check") return ok(digest + "  -\n");
      if (cmd === "powershell.exe" && args.at(-1).includes("Get-FileHash")) return ok(digest.toUpperCase() + "\r\n");
      if (cmd === tool) {
        if (args[0] === "--snapshot") return ok("123 345");
        if (args.length === 1) return ok("10\r\n");
        if (args.length === 4) return ok(args[2] === "160" ? "113 160" : "1273 1800");
      }
      return fail(127);
    },
  };
  const docs = functionsFrom(documents, host, ["documentPreview", "nativePdfSnapshot", "renderPage", "forgetTools"]);
  const preview = functionsFrom(previews, { ...host, ...docs }, ["stamp", "readMedia", "pageImage", "discard"]);
  return { ...preview, ...docs, tool, calls, removed };
}

for (const wsl of [null, "Ubuntu-22.04"]) {
  test((wsl || "Windows") + " uses the managed Windows helper for pages and thumbnails", async () => {
    const p = fixture({ wsl });
    const path = (wsl ? "/work/" : "C:/Work/") + "资料 ' $() [1].PDF";
    const stamp = await p.stamp(path, null);
    const m = await p.readMedia(path, null, "pdf", stamp, null, 1);
    assert.deepEqual([m.renderer, m.pages, m.page, m.width, m.height], ["pdfium", 10, 1, 1273, 1800]);
    assert.ok(m.asset.startsWith("data/file-editor-preview/"));
    assert.equal(m.source, m.dir + "/file.pdf");
    if (wsl) {
      const copy = p.calls.find(c => c.args[2] === "loopy-pdf-copy");
      assert.deepEqual(Array.from(copy.args.slice(3)), [path, hostPath(m.source), "123 345", "124", "123"]);
      assert.ok(!copy.args[1].includes(path));
      assert.ok(!p.calls.some(c => c.cmd === "powershell.exe"));
      assert.equal(p.calls.find(c => c.args[2] === "loopy-pdf-check").args[3], p.tool);
    } else {
      const powershell = p.calls.filter(c => c.cmd === "powershell.exe");
      assert.equal(powershell.length, 1);
      assert.match(powershell[0].args.at(-1), /Loopy''s 资料/);
      const snapshots = p.calls.filter(c => c.args[0] === "--snapshot");
      assert.equal(snapshots.length, 2);
      assert.deepEqual(Array.from(snapshots[1].args), ["--snapshot", hostPath(path), hostPath(m.source)]);
    }
    assert.ok(!p.calls.some(c => ["pdfinfo", "mutool", "pdftoppm"].includes(c.cmd)));
    assert.ok(p.calls.every(c => c.opts.timeout > 0 && !c.opts.on));
    const last = await p.readMedia(path, null, "pdf", stamp, m, 999);
    assert.equal(last.page, 10);
    const [thumb, same] = await Promise.all([p.pageImage(last, 10, true), p.pageImage(last, 10, true)]);
    assert.equal(thumb, same);
    assert.deepEqual([thumb.width, thumb.height], [113, 160]);
    const render = p.calls.filter(c => c.cmd === p.tool && c.args.length === 4);
    assert.deepEqual(render.map(c => Array.from(c.args.slice(1, 3))), [["1", "1800"], ["10", "1800"], ["10", "160"]]);
    assert.equal(render[2].args[0], hostPath(m.source));
    assert.equal(render[2].args[3], hostPath(thumb.file));
    const count = p.calls.length;
    assert.equal((await p.readMedia(path, null, "pdf", stamp, last, 1)).asset, m.asset);
    assert.equal(p.calls.length, count);
  });
}

test("WSL passes Linux paths to the Poppler fallback if the helper is unverified", async () => {
  const p = fixture({ wsl: "Ubuntu", override(cmd, args) {
    if (args[2] === "loopy-pdf-check") return ok("00".repeat(32));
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
      if (error === 17 && args[0] === "--snapshot") return ok("123 346");
      if (args.length === 1) return fail(error);
    } });
    await assert.rejects(p.readMedia("C:/source.pdf", null, "pdf", { key: "123 345", size: 123 }), message);
    assert.ok(p.removed.some(path => path.endsWith("/file.pdf")));
    if (error === 17) assert.ok(p.calls.every(c => c.cmd !== p.tool || c.args[0] === "--snapshot"));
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
  assert.deepEqual(p.calls.map(c => c.args[2]), ["loopy-pdf-copy"]);
});

test("a rejected Windows snapshot is never retried with an unbounded copy", async () => {
  const p = fixture({ override(cmd, args) { if (args[0] === "--snapshot") return fail(10); } });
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
