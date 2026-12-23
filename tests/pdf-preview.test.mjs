import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events, functionsFrom, view } from "./mod-view.mjs";
import { hostPath } from "../mods/file-editor/windows-image.js";
import { ImageCache } from "../mods/file-editor/image-cache.js";

const documents = new URL("../mods/file-editor/documents.js", import.meta.url);
const worker = new URL("../mods/file-editor/pdf-worker.js", import.meta.url);
const previews = new URL("../mods/file-editor/preview.js", import.meta.url);
const home = "C:/Users/Loopy's 资料/.config/herdr-app";
const exe = "loopy/pdf/loopy-pdf.exe", guest = "/mnt/c/Users/Loopy's 资料/.config/herdr-app";
const digest = "ab".repeat(32);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = code => ({ code, stdout: "", stderr: "" });
const first = page => "10 " + Math.min(10, page) + " 1273 1800\r\n";

function fixture({ wsl = null, platform = "windows", bridge = true, override = () => {}, workerReply = () => {} } = {}) {
  const calls = [], removed = [], files = new Set();
  const requests = [], messages = new Map(), running = new Map();
  const tool = wsl ? guest + "/" + exe : hostPath(home + "/" + exe);
  function render(args) {
    if (args[0] === "--snapshot") return ok("123 345");
    if (args[0] === "--open") return ok((args.length === 5 ? "123 345\r\n" : "") + first(args[2]));
    if (args[0] === "--thumbs") return ok("113 160\r\n".repeat((args.length - 2) / 2));
    if (args.length === 4) return ok(args[2] === "160" ? "113 160" : "1273 1800");
    return fail(2);
  }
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
      if (opts.timeout === 600000) {
        const dir = args.at(-1).replaceAll("\\", "/");
        return new Promise(exit => running.set(dir, { exit, combined: cmd === "sh" }));
      }
      if (cmd === "wslpath") return ok(args[1].replaceAll("\\", "/").replace(home, guest) + "\n");
      if (cmd === "sh" && args[2] === "preview-stat") return ok("123 345");
      if (cmd === "sh" && args[2] === "loopy-pdf-copy") return ok("123 345\n" + (args[7] ? first(args[10]) : ""));
      if (cmd === "sh" && args[2] === "loopy-pdf-check") return ok(tool);
      if (cmd === "certutil.exe") return ok("SHA256 哈希\r\n" + digest.toUpperCase() + "\r\n完成\r\n");
      if (cmd === "powershell.exe" && args.at(-1).includes("Get-FileHash")) return ok(digest.toUpperCase() + "\r\n");
      if (cmd === tool) return render(args);
      return fail(127);
    },
  };
  const client = functionsFrom(worker, {
    ...host, readdir: async () => [],
    writeFile: async (name, data) => {
      if (name.endsWith("/stop")) return running.get(name.slice(0, -5))?.exit(ok());
      assert.ok(data.endsWith("\n"));
      const args = JSON.parse(data);
      messages.set(name.replace(/\.req$/, ".json"), args);
      requests.push(args);
    },
    exists: async name => messages.has(name) && running.has(name.slice(0, name.lastIndexOf("/"))),
    readFile: async name => {
      const args = messages.get(name);
      const reply = workerReply(args) ?? render(args);
      if (name.endsWith("/1.json") && running.get(name.slice(0, -7)).combined) {
        reply.tool = tool;
        reply.guest = bridge;
        reply.stdout = "123 345\n" + reply.stdout;
      }
      return JSON.stringify(reply);
    },
    unlink: async name => messages.delete(name),
    rmdir: async dir => running.delete(dir),
  }, ["withPdfWorker", "stopPdfWorker"]);
  // Leave the server's lifetime out of events().settle(), just like a live editor.
  const withPdfWorker = (cx, fn) => client.withPdfWorker({ ...cx, spawn: fn => fn() }, fn);
  const docs = functionsFrom(documents, { ...host, ...client, withPdfWorker },
    ["documentPreview", "nativePdfSnapshot", "workerPdfSnapshot", "openLocalPdf", "renderThumbnails", "renderPage", "forgetTools"]);
  const preview = functionsFrom(previews, { ...host, ...docs },
    ["stamp", "readMedia", "pageImage", "discard", "binary", "releaseMedia", "removePage"]);
  return { ...preview, ...docs, tool, calls, removed, files, requests, running };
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

  test((wsl || "Windows") + " validates an idle page without restoring the PDF or starting a renderer", async () => {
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
    if (wsl) assert.equal(args[2], "preview-stat");
    else assert.deepEqual(Array.from(args), ["--snapshot", hostPath(path)]);
    await p.releaseMedia(again);
    assert.deepEqual(p.removed, [media.source], "closing a cached page does not unlink a missing source");
    p.files.clear();
    const repaired = await p.readMedia(path, null, "pdf");
    assert.notEqual(repaired.asset, media.asset);
    await p.releaseMedia(repaired);
    p.files.add("file.pdf.png");
    const forced = await p.readMedia(path, null, "pdf", undefined, null, 1, true);
    assert.notEqual(forced.asset, repaired.asset);
  });

  test((wsl || "Windows") + " reuses the worker for cached pages and shares one lazy copy across page and thumbnail jobs", async () => {
    const p = fixture({ wsl });
    const { cx } = events();
    const path = wsl ? "/work/图 ' $() [1].pdf" : "C:/work/图 ' $() [1].pdf";
    const original = wsl ? path : hostPath(path);
    const load = () => p.readMedia(path, null, "pdf", undefined, null, 1, false, cx);
    const m = await load();
    p.files.add("file.pdf.png");
    await p.releaseMedia(m);
    p.calls.length = p.requests.length = 0;
    const cached = await load();
    assert.equal(cached.asset, m.asset);
    assert.deepEqual(p.requests, [["--snapshot", original]]);
    cached.wanted = [-1, -2];
    const [page, thumb] = await Promise.all([
      p.pageImage({ ...cached }, 2, false, cx), p.pageImage(cached, 1, true, cx),
    ]);
    assert.equal(page.height, 1800);
    assert.equal(thumb.height, 160);
    assert.equal(cached.cache.get(-2).height, 160);
    assert.deepEqual(p.requests.filter(a => a[0] === "--snapshot").slice(1), [["--snapshot", original, hostPath(m.source)]]);
    assert.equal(p.calls.length, 0);
    await p.releaseMedia(cached);
    assert.deepEqual(p.removed, [m.source, m.source]);
    p.forgetTools();
  });
}

test("a stale restore cannot mix newly changed pages with an idle PDF", async () => {
  const p = fixture({ wsl: "Ubuntu", workerReply(args) {
    if (args[0] === "--snapshot" && args.length === 3) return ok("123 346");
  } });
  const { cx } = events();
  const load = () => p.readMedia("/doc.pdf", null, "pdf", undefined, null, 1, false, cx);
  const first = await load();
  p.files.add("file.pdf.png");
  await p.releaseMedia(first);
  const cached = await load();
  await assert.rejects(p.pageImage(cached, 2, false, cx), /changed/);
  assert.equal(cached.cache.has(2), false);
  assert.deepEqual(p.requests.map(a => a[0]), ["--open", "--snapshot", "--snapshot"]);
  p.forgetTools();
});

test("an immediate reopen can take the finished PNGs from a tab closing during a render", async () => {
  const { cx } = events();
  const p = fixture({ wsl: "Ubuntu" });
  const load = () => p.readMedia("/doc.pdf", null, "pdf", undefined, null, 1, false, cx);
  const first = await load();
  p.files.add("file.pdf.png");
  const tile = p.pageImage(first, 2, false, cx).then(item => p.files.add(item.file.split("/").pop()));
  const [, , cached] = await Promise.all([tile, p.releaseMedia(first), load()]);
  assert.equal(cached.asset, first.asset);
  assert.equal(cached.cache.get(2).height, 1800);
  assert.deepEqual(p.requests.map(a => a[0]), ["--open", hostPath(first.source), "--snapshot"]);
  p.forgetTools();
});

test("the live WSL version check invalidates replaced and deleted PDFs before showing cached pages", async () => {
  let key = "123 345";
  const p = fixture({ wsl: "Ubuntu", workerReply(args) {
    if (args[0] === "--snapshot") return key ? ok(key) : fail(20);
    if (args[0] === "--open" && args.length === 5) return ok(key + "\n" + first(1));
  } });
  const { cx } = events();
  const load = () => p.readMedia("/doc.pdf", null, "pdf", undefined, null, 1, false, cx);
  const old = await load();
  p.files.add("file.pdf.png");
  await p.releaseMedia(old);
  key = "123 346";
  const current = await load();
  assert.notEqual(current.asset, old.asset);
  assert.equal(current.key, key);
  await p.releaseMedia(current);
  key = null;
  await assert.rejects(load(), /no longer there/);
  assert.deepEqual(p.requests.map(a => a[0]), ["--open", "--snapshot", "--open", "--snapshot"]);
  assert.equal(p.calls.length, 1);
  p.forgetTools();
});

test("WSL without the pipe falls back to the bounded shell copy and polling never keeps the worker alive", async () => {
  const { cx } = events();
  for (const bridge of [true, false]) {
    const p = fixture({ wsl: "Ubuntu", bridge });
    const load = path => p.readMedia(path, null, "pdf", undefined, null, 1, false, cx);
    await load("/a.pdf");
    const next = await load("/b.pdf");
    assert.equal(p.calls.length, bridge ? 1 : 2);
    assert.equal(p.requests[1].length, bridge ? 5 : 4);
    if (bridge) assert.equal(p.requests[1].at(-1), "/b.pdf");
    p.files.add("file.pdf.png");
    await p.releaseMedia(next);
    const cached = await load("/b.pdf");
    assert.equal(next.dir, cached.dir);
    await p.pageImage(cached, 2, false, cx);
    if (bridge) assert.equal(p.calls.length, 1);
    else assert.deepEqual(p.calls.slice(-2).map(c => c.args[2]), ["preview-stat", "loopy-pdf-copy"]);
    await p.stamp("/b.pdf", null);
    assert.equal(p.calls.at(-1).args[2], "preview-stat");
    p.forgetTools();
  }
});

test("the WSL pipe preserves literal paths, limits copies and survives failed requests", {
  skip: process.platform !== "linux" || !existsSync("/bin/bash"),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "loopy-pdf-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, "中文 '$() \n.txt.pdf"), dest = join(root, "file.pdf");
  await writeFile(original, "1234");
  await writeFile(join(root, "large.pdf"), "12345");
  await writeFile(join(root, "wslpath"), "#!/bin/sh\nprintf '%s\\n' \"$2\"\n", { mode: 0o700 });
  // Use the real WSL shell with a small stand-in for the Windows pipe peer.
  const tool = join(root, "peer");
  await writeFile(tool, String.raw`#!/bin/bash
set -eu
request() {
  printf '%s\0%s\0' "$1" "$2"
  IFS= read -r response
}
request "$ORIGINAL" ""
[[ "$response" == "0 4 "* && ! -e "$DEST" ]]
stamp=$response
request "$PWD/missing.pdf" "$DEST"
[[ "$response" == "20 "* && ! -e "$DEST" ]]
request "$PWD/large.pdf" "$DEST"
[[ "$response" == "19 "* && ! -e "$DEST" ]]
request "$ORIGINAL" "$DEST"
[[ "$response" == "$stamp" ]]
`, { mode: 0o700 });
  const { FILE_STAMP } = functionsFrom(previews, {}, ["FILE_STAMP"]);
  const { WSL_BRIDGE } = functionsFrom(documents, {}, ["WSL_BRIDGE"]);
  const r = spawnSync("/bin/bash", ["-p", "-c", FILE_STAMP + WSL_BRIDGE, "pdf", tool, root, "key", "4"], {
    cwd: root, timeout: 5000, encoding: "utf8",
    env: { PATH: root + ":" + process.env.PATH, ORIGINAL: original, DEST: dest },
  });
  assert.equal(r.status, 0, r.stderr || r.error?.message);
  assert.equal(await readFile(dest, "utf8"), "1234");
});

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
  assert.deepEqual(p.calls.map(c => c.args[2]), ["loopy-pdf-copy"]);
  const args = p.calls[0].args;
  assert.equal(args[7], hostPath(home + "/" + exe));
  assert.equal(args[8], digest);
  assert.match(args[1], /sha256sum/);
  assert.match(args[1], /--serve/);
  editor.requestPages(d, [10, 9, -3, -4, -5, -6, -7, -8, -9, -10], cx);
  await settle();
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.requests.map(a => a[0]), ["--open", hostPath(d.media.source), "--thumbs", "--thumbs"]);
  assert.deepEqual(p.requests.slice(2).map(a => a.length), [14, 6]);
  for (let n = 3; n <= 10; n++) assert.equal(d.media.cache.get(-n).height, 160);
  p.forgetTools();
});

for (const wsl of [null, "Ubuntu-22.04"]) {
  test((wsl || "Windows") + " serializes simultaneous opens, reuses one renderer and restarts after idle exit", async () => {
    const p = fixture({ wsl });
    const { cx } = events();
    const open = path => p.readMedia((wsl ? "/work/" : "C:/") + path, null, "pdf", undefined, null, 1, false, cx);
    assert.equal(p.running.size, 0);
    const [a, b] = await Promise.all([open("a.pdf"), open("b.pdf")]);
    assert.notEqual(a.dir, b.dir);
    assert.equal(p.running.size, 1);
    assert.equal(p.calls.filter(c => c.opts.timeout === 600000).length, 1);
    assert.deepEqual(p.requests.map(a => a[1]), [hostPath(a.source), hostPath(b.source)]);
    p.running.values().next().value.exit(ok());
    await cx.sleep(0);
    assert.equal(p.running.size, 0);
    const page = await p.pageImage(b, 4, false, cx);
    assert.equal(page.height, 1800);
    assert.equal(p.running.size, 1);
    assert.equal(p.calls.at(-1).args[0], "--serve");
    p.forgetTools();
    await cx.sleep(0);
    assert.equal(p.running.size, 0);
  });
}

test("failed WSL staging and verification cannot run an untrusted renderer", async () => {
  const { cx } = events();
  for (const code of [17, 19, 21]) {
    const p = fixture({ wsl: "Ubuntu", override(cmd, args) {
      if (args[2] === "loopy-pdf-copy") return { ...fail(code), stdout: code === 21 ? "123 345\n" : "" };
    } });
    await assert.rejects(p.readMedia("/work/test.pdf", null, "pdf", undefined, null, 1, false, cx),
      code === 17 ? /changed/ : code === 19 ? /50 MiB/ : /Cannot preview/);
    assert.equal(p.running.size, 0);
    assert.ok(!p.calls.some(c => c.cmd === p.tool));
    assert.equal(p.calls.some(c => c.cmd === "pdfinfo"), code === 21);
  }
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
