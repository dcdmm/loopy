import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { functionsFrom } from "./mod-view.mjs";
import { ImageCache } from "../mods/file-editor/image-cache.js";
import { hostPath, nativeSnapshot, windowsImage } from "../mods/file-editor/windows-image.js";

const source = new URL("../mods/file-editor/preview.js", import.meta.url);
const helper = fileURLToPath(new URL("../mods/file-editor/image-snapshot.py", import.meta.url));
const limit = 50 * 1024 * 1024;
const png = new URL("../docs/timeline.png", import.meta.url);

function previews(root, exec, settings = () => ({})) {
  return functionsFrom(source, { appHome: () => root, app: () => ({ platform: "windows" }),
    exec, windowsImage, nativeSnapshot, ImageCache, hostPath, settings, mkdir, readdir, rmdir, unlink, writeFile,
    exists: path => access(path).then(() => true, () => false) },
    ["readMedia", "releaseMedia", "discard", "stamp", "pruneWindows", "FILE_STAMP"]);
}

test("native Windows checks the image version and decodes in a single host call", async () => {
  const calls = [];
  const { FILE_STAMP } = previews("C:/test");
  const path = "C:/Work/it's [1] 中文.png";
  const info = await windowsImage(path, "C:/Cache/a", undefined, FILE_STAMP, async (name, args) => {
    calls.push([name, args.at(-1)]);
    return { code: 0, stdout: "192 123456789\r\n3200 200 2400 150\r\n" };
  }, limit);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "powershell.exe");
  assert.ok(calls[0][1].includes("'C:\\Work\\it''s [1] 中文.png'"));
  assert.ok(calls[0][1].includes("'C:\\Cache\\a\\image.png'"));
  assert.deepEqual(info, { info: { key: "192 123456789", size: 192 }, width: 3200, height: 200, displayWidth: 2400, displayHeight: 150 });
});

test("the native helper stages a PNG once and invalidates replacement files even at the same timestamp", async t => {
  const root = await mkdtemp(join(tmpdir(), "loopy image test "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "截图 '[3]'.png");
  await copyFile(png, path);
  const script = process.platform === "win32" ? "py" : "python3";
  const calls = [];
  const run = async (name, args, options) => {
    assert.equal(name, "py");
    assert.deepEqual(args.slice(0, 4), ["-3", "-I", "-B", "-S"]);
    assert.equal(args[5], hostPath(path));
    calls.push(args[6] ? "open" : "stat");
    args[4] = helper;
    args[5] = path;
    if (process.platform !== "win32") {
      args[6] = args[6].replaceAll("\\", "/");
      args.shift();
    }
    const r = spawnSync(script, args, { ...options, encoding: "utf8" });
    assert.notEqual(r.status, null, r.error?.message);
    assert.equal(r.stderr, "");
    return { code: r.status, stdout: r.stdout };
  };
  const { readMedia, stamp, releaseMedia } = previews(root, run);
  // Use a Windows-style path in the host even when exercising the helper on Linux.
  const local = hostPath(path);
  const open = () => readMedia(local, null, "image");
  const first = await open();
  assert.equal(first.ext, "png");
  assert.deepEqual(await readFile(first.file), await readFile(png));
  releaseMedia(first);
  const again = await open();
  assert.equal(first.asset, again.asset);
  assert.deepEqual(calls, ["open", "stat"]);
  releaseMedia(again);
  const info = await stamp(local);
  assert.equal(info.key, first.key);
  assert.ok(info.identity);
  const replaced = await readMedia(local, null, "image", { ...info, identity: "different" });
  assert.notEqual(replaced.asset, first.asset);
  const snapshot = (info, cap = limit) => nativeSnapshot(helper, local, root, info, run, cap);
  await assert.rejects(snapshot({ key: "stale" }), /changed/);
  await assert.rejects(snapshot(null, 8), /50 MiB/);
  const damaged = await readFile(path);
  damaged[damaged.length - 9] ^= 1;
  await writeFile(path, damaged);
  assert.equal(await snapshot(null), null);
  await writeFile(path, damaged.subarray(0, 16));
  assert.equal(await snapshot(null), null);
  await unlink(path);
  assert.equal(await stamp(local), null);
  releaseMedia(replaced);
  await assert.rejects(open(), /no longer/);
});

test("a missing Windows Python launcher falls back to WIC without retrying on every poll", async () => {
  const { nativeSnapshot } = functionsFrom(new URL("../mods/file-editor/windows-image.js", import.meta.url),
    {}, ["nativeSnapshot"]);
  let calls = 0;
  const missing = async () => { calls++; throw Error("Missing launcher"); };
  for (const dir of ["C:/data", null, "C:/data"]) {
    assert.equal(await nativeSnapshot(helper, "C:/a.png", dir, null, missing, limit), null);
  }
  assert.equal(calls, 1);
});

test("WSL without FFmpeg gives Windows a bounded staged copy and keeps the Linux version", async () => {
  const calls = [];
  const path = "/root/a '$(test).webp";
  const result = await windowsImage(path, "C:/Cache/temp", undefined, "STAMP", async (name, args) => {
    calls.push([name, args]);
    if (name === "sh") return { code: 0, stdout: "100 2 3 2026-01-01\n" };
    return { code: 0, stdout: "640 480 640 480\n" };
  }, limit);
  assert.deepEqual(calls.map(c => c[0]), ["sh", "powershell.exe"]);
  assert.equal(calls[0][1][3], path);
  assert.ok(!calls[0][1][1].includes(path));
  const script = calls[1][1].at(-1);
  assert.ok(script.includes("'C:\\Cache\\temp\\source'") && !script.includes(path));
  assert.equal(result.info.key, "100 2 3 2026-01-01");
  assert.equal(result.width, 640);
});

test("changed, oversized or invalid images never yield a preview asset", async () => {
  const { readMedia } = previews("unused", () => assert.fail("unexpected host call"));
  await assert.rejects(readMedia("/large.png", null, "image", { size: limit + 1 }), /50 MiB/);
  await assert.rejects(readMedia("/missing.png", null, "image", null), /no longer/);
  const render = reply => windowsImage("C:/test.gif", "C:/app/data/test", undefined, "", async () => reply, limit);
  for (const [code, reason] of [[17, /changed/], [18, /megapixel/], [19, /50 MiB/]])
    await assert.rejects(render({ code }), reason);
  for (const pixels of ["0 8 1 1", "6000 7000 2 2", "960 450 2600 1", "NaN 1 1 1"])
    await assert.rejects(render({ code: 0, stdout: "100 1\n" + pixels }), /Invalid/);
  assert.equal(await render({ code: 1 }), null);
});

test("a damaged image gets a useful error and leaves no cache or source file behind", async t => {
  const root = await mkdtemp(join(tmpdir(), "loopy bad image "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const { readMedia } = previews(root, async (name, args) => {
    calls.push(name);
    if (name === "sh") {
      const dir = args[4].replaceAll("\\", "/");
      await writeFile(join(dir, "source"), "broken");
      await writeFile(join(dir, "image.png"), "");
      return { code: 0, stdout: "6 broken\n" };
    }
    if (name === "powershell.exe") return { code: 1 };
    throw new Error("Unavailable");
  });
  await assert.rejects(readMedia("/project/broken.jpg", null, "image"), /damaged/);
  assert.deepEqual(calls, ["sh", "powershell.exe", "magick"]);
  assert.deepEqual(await readdir(join(root, "data/file-editor-preview")), []);
});

// Run the cache and real filesystem operations on every platform. Only the
// guest copy and stat calls are simulated, including same-size replacements.
async function cachedPreview(t) {
  const root = await mkdtemp(join(tmpdir(), "loopy cache "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = { version: "123 1", wsl: "Ubuntu" }, calls = [];
  const { readMedia, releaseMedia, discard } = previews(root, async (name, args) => {
    assert.equal(name, "sh");
    calls.push(args[2]);
    if (args[2] === "preview-stat") return { code: source.version ? 0 : 2, stdout: source.version };
    assert.equal(args[2], "loopy-image");
    const dir = args[4].replaceAll("\\", "/");
    await writeFile(join(dir, "image.png"), source.version);
    return { code: 0, stdout: source.version + "\npng,40,32 40 32\n" };
  }, () => ({ wsl: source.wsl }));
  const open = (force = false) => readMedia("/project/a.png", null, "image", undefined, null, 1, force);
  return { open, releaseMedia, discard, source, calls };
}

test("reopening checks only the stamp and concurrent panes never share ownership", async t => {
  const { open, releaseMedia, discard, calls } = await cachedPreview(t);
  const first = await open();
  releaseMedia(first);
  const again = await open();
  assert.equal(again.file, first.file);
  assert.deepEqual(calls, ["loopy-image", "preview-stat"]);
  releaseMedia(again);
  const [a, b] = await Promise.all([open(), open()]);
  assert.notEqual(a.dir, b.dir);
  assert.ok([a.file, b.file].includes(first.file));
  await discard(a.dir);
  assert.equal(await readFile(b.file, "utf8"), "123 1");
});

test("cached previews reject changed or deleted sources, lost assets and forced reloads", async t => {
  const { open, releaseMedia, source } = await cachedPreview(t);
  const first = await open();
  releaseMedia(first);
  source.version = "123 2";
  const changed = await open();
  assert.notEqual(changed.asset, first.asset);
  assert.equal(await readFile(changed.file, "utf8"), source.version);
  releaseMedia(changed);
  await unlink(changed.file);
  const repaired = await open();
  assert.notEqual(repaired.asset, changed.asset);
  releaseMedia(repaired);
  const forced = await open(true);
  assert.notEqual(forced.asset, repaired.asset);
  releaseMedia(forced);
  source.version = null;
  await assert.rejects(open(), /no longer/);
});

test("identical paths and stamps in distinct WSL distributions have separate previews", async t => {
  const { open, releaseMedia, source } = await cachedPreview(t);
  const first = await open();
  releaseMedia(first);
  source.wsl = "Debian";
  assert.notEqual((await open()).asset, first.asset);
  source.wsl = "Ubuntu";
  assert.equal((await open()).asset, first.asset);
});

test("Windows pruning removes only expired preview directories without starting PowerShell", async t => {
  const root = await mkdtemp(join(tmpdir(), "loopy prune "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "data/file-editor-preview");
  const stale = "preview.1000000000000-old", recent = `preview.${Date.now()}-new`;
  for (const name of [stale, recent, "preview.other"]) {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, "image.jpg"), "photo");
  }
  const calls = [];
  await previews(root, async cmd => { calls.push(cmd); }).pruneWindows();
  assert.deepEqual(calls, []);
  assert.deepEqual((await readdir(dir)).sort(), [recent, "preview.other"]);
});

const skipGuest = process.platform !== "linux" || ["ffmpeg", "ffprobe"].some(exe => spawnSync(exe, ["-version"]).status !== 0);

async function guest(t) {
  const root = await mkdtemp(join(tmpdir(), "loopy image "));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, ...previews(root, async (cmd, args, options) => {
    assert.equal(cmd, "sh");
    // Stand in for the WSL mount translation only. Run the actual guest script.
    const script = 'wslpath() { printf "%s\\n" "$2" | tr "\\\\\\\\" "/"; }\n' + args[1];
    const r = spawnSync("sh", ["-c", script, ...args.slice(2)], { ...options, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  }) };
}

test("the WSL script preserves PNG bytes without rewriting its source", { skip: skipGuest }, async t => {
  const { root, readMedia, discard, stamp } = await guest(t);
  const path = join(root, "图 ' [2] $(test).PNG");
  await copyFile(png, path);
  const before = await readFile(path);
  const first = await readMedia(path, null, "image");
  assert.deepEqual([first.width, first.height], [before.readUInt32BE(16), before.readUInt32BE(20)]);
  assert.ok(first.asset.startsWith("data/file-editor-preview/"));
  assert.deepEqual(await readdir(first.dir), ["image.png"]);
  assert.deepEqual(await readFile(first.file), before);
  const same = await stamp(path);
  assert.equal(await readMedia(path, null, "image", same, first), first);
  await unlink(first.file);
  const repaired = await readMedia(path, null, "image", same, first);
  assert.notEqual(repaired.asset, first.asset);
  assert.deepEqual(await readFile(repaired.file), before);
  await discard(first.dir);
  assert.deepEqual(await readFile(path), before);
  await copyFile(new URL("../docs/files.png", import.meta.url), path);
  const replaced = await readMedia(path, null, "image", await stamp(path), repaired);
  assert.notEqual(replaced.asset, repaired.asset);
  await discard(repaired.dir);
  await discard(replaced.dir);
  assert.deepEqual(await readdir(join(root, "data/file-editor-preview")), []);
});

test("WSL keeps JPEG bytes for small photos and scales oversized photos to PNG", { skip: skipGuest }, async t => {
  const { root, readMedia, discard } = await guest(t);
  const path = join(root, "photo.JPEG");
  for (const width of [32, 3200]) {
    const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i", `color=red:size=${width}x40`,
      "-threads", "1", "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1"]);
    assert.equal(r.status, 0, r.stderr.toString());
    await writeFile(path, r.stdout);
    const media = await readMedia(path, null, "image");
    assert.equal(media.width, width);
    if (width === 32) {
      assert.match(media.asset, /\/image\.jpg$/);
      assert.deepEqual(await readFile(media.file), r.stdout);
      const decoded = await readMedia(path, null, "image", undefined, media, 1, true);
      assert.match(decoded.asset, /\/image\.png$/);
      await discard(decoded.dir);
    } else {
      assert.match(media.asset, /\/image\.png$/);
      assert.deepEqual([media.displayWidth, media.displayHeight], [2400, 30]);
    }
    await discard(media.dir);
    assert.deepEqual(await readFile(path), r.stdout);
  }
  assert.deepEqual(await readdir(join(root, "data/file-editor-preview")), []);
});

test("the Windows helper leaves JPEGs with EXIF, damaged tables or a missing end marker to the decoder", { skip: skipGuest }, async t => {
  const root = await mkdtemp(join(tmpdir(), "loopy jpeg "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "photo.jpeg");
  const data = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:size=32x40",
    "-threads", "1", "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1"]).stdout;
  const stage = async bytes => {
    await writeFile(path, bytes);
    const r = spawnSync("python3", ["-I", "-B", "-S", helper, path, root, "", String(limit)], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const app1 = tag => Buffer.concat([data.subarray(0, 2), Buffer.from([255, 225, 0, 6]), Buffer.from(tag), data.subarray(2)]);
  const broken = Buffer.from(data);
  const pos = broken.indexOf(Buffer.from([255, 196]));
  assert.ok(pos > 0);
  broken[pos + 5] = 127;
  for (const bytes of [app1("Exif"), broken, data.subarray(0, -1)]) assert.equal(await stage(bytes), null);
  const photo = app1("XMP\0");
  assert.equal((await stage(photo)).ext, "jpg");
  assert.deepEqual(await readFile(join(root, "image.jpg")), photo);
});
