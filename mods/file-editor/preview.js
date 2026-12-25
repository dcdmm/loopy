// Loopy adaptation of Herdr Power Tools: check WSL files in Linux and pass the Windows
// path to PowerShell only when staging a preview or opening a document externally.
// Preview files are staged under data/, where GPUI's image loader can read them.
// Each version gets a new path so GPUI cannot reuse a texture from an earlier render.
import { appHome, exec, home, settings, window as app } from "herdr";
import { sh } from "./sh.js";
import { hostPath, nativeSnapshot, windowsImage } from "./windows-image.js";
import { ImageCache } from "./image-cache.js";
import { documentPreview, renderPage, renderThumbnails, forgetTools, nativePdfSnapshot, workerPdfSnapshot, openLocalPdf } from "./documents.js";
import { exists, mkdir, readdir, rmdir, unlink, writeFile } from "fs/promises";

const MAX_BYTES = 50 * 1024 * 1024;
const RASTER = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|hei[cf]|avif)$/i;
// Keep an automatically loaded Markdown asset below Core's 8 MiB stdout limit.
const MAX_INLINE_BYTES = 8 * 1024 * 1024 - 1;
const MAX_INLINE_PIXELS = 40_000_000;
const INLINE_FORMAT = {
  png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp", bmp: "bmp", ico: "ico",
  icns: "icns", tif: "tiff", tiff: "tiff", heic: "heic", heif: "heic", avif: "avif",
};
const PROJECT_ROOT = `
base=$(realpath -- "$1") && [ -d "$base" ] || exit 1
root=$base
if worktree=$(git -C "$base" rev-parse --show-toplevel 2>/dev/null); then
  worktree=$(realpath -- "$worktree") || exit 1
  case "$base/" in "\${worktree%/}/"*) root=$worktree ;; esac
fi
[ "$root" != / ] || exit 1
project_file() {
  file=$(realpath -- "$1") || return 1
  case "$file" in "\${root%/}/"*) [ -f "$file" ] ;; *) return 1 ;; esac
}`;
const PROJECT_IMAGE = `${PROJECT_ROOT}
project_file "$2" || exit 1
exec 3<"$file" || exit 1
if [ "$(uname)" = Darwin ]; then
  [ -f /dev/fd/3 ] && [ "$(realpath -- "$file")" = "$file" ] || exit 1
  descriptor=$(stat -L -f '%i %z %m %c' -- /dev/fd/3) && named=$(stat -L -f '%i %z %m %c' -- "$file") || exit 1
  [ "$descriptor" = "$named" ] || exit 1
else
  fd="/proc/$$/fd/3"
  opened=$(realpath -- "$fd") && [ -f "$fd" ] || exit 1
  case "$opened" in "\${root%/}/"*) ;; *) exit 1 ;; esac
fi
exec head -c "$3" <&3`;
const FILE_STAMP = `system=$(uname)
file_stamp() {
  if [ "$system" = Darwin ]; then
    stat -L -f '%z %d %i %.9Fm %.9Fc' "$1"
  else
    stat -Lc '%s %d %i %y %z' -- "$1"
  fi
}`;
const STAT = `${FILE_STAMP}
[ -f "$1" ] || exit 2
file_stamp "$1"`;

// One WSL process checks both the worktree file and the last commit.
// An untracked file has a valid stamp and no blob.
const TEXT_CHECK = `${STAT} || exit 1
git rev-parse --verify --quiet "HEAD:./$2" 2>/dev/null || :`;

export async function textCheck(path) {
  const slash = path.lastIndexOf("/");
  const r = await exec("sh", ["-c", TEXT_CHECK, "editor-check", path, path.slice(slash + 1)],
    { cwd: path.slice(0, slash) || "/", timeout: 10000 });
  if (r.code === 2) return { info: null };
  const [key, hash, ...extra] = r.stdout.trimEnd().split("\n");
  const size = Number(key.split(" ")[0]);
  if (r.code || extra.length || !/^\d+ /.test(key) || !Number.isSafeInteger(size) ||
      (hash && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash))) {
    throw Error("Could not check the text file");
  }
  return { info: { key, size }, oid: hash || null };
}

export function format(path) {
  if (RASTER.test(path)) return "image";
  if (/\.(docx?|rtf|odt|pptx?|odp)$/i.test(path)) return "document";
  if (/\.(xlsx?|ods)$/i.test(path)) return "sheet";
  if (/\.pdf$/i.test(path)) return "pdf";
  if (/\.svg$/i.test(path)) return "svg";
  if (/\.html?$/i.test(path)) return "html";
  if (/\.csv$/i.test(path)) return "csv";
  if (/\.(md|markdown|mdx)$/i.test(path)) return "markdown";
  return null;
}

export const binary = kind => ["image", "pdf", "document", "sheet"].includes(kind);

async function checked(command, args, options, run = exec) {
  const result = await run(command, args, options);
  if (result.code !== 0) throw new Error(result.stderr.trim().split("\n")[0] || `${command} failed`);
  return result.stdout.trim();
}

const helper = () => appHome() + "/mods/file-editor/image-snapshot.py";
export async function stamp(path, on, run = exec, cx) {
  if (cx && !on && windows() && format(path) === "pdf" && run === exec) {
    const info = await workerPdfSnapshot(path, cx);
    if (info !== undefined) return info;
  }
  const native = !on && windows() && !path.startsWith("/");
  if (native && format(path) === "pdf" && run === exec && !settings()?.wsl) {
    const info = await nativePdfSnapshot(path);
    if (info !== undefined) return info;
  }
  if (native && RASTER.test(path) && run === exec) {
    const snapshot = await nativeSnapshot(helper(), path, null, null, run, MAX_BYTES);
    if (snapshot) return snapshot.info;
  }
  const r = native
    ? await run("powershell.exe", ["-NoProfile", "-Command",
      `$f = Get-Item -LiteralPath ${literal(path)} -ErrorAction Stop; if (!$f.PSIsContainer) { Write-Output "$($f.Length) $($f.LastWriteTimeUtc.Ticks)" }`], { timeout: 5000 })
    : await run("sh", ["-c", STAT, "preview-stat", path], { on, timeout: 5000 });
  if (r.code === 2) return null;
  const key = r.stdout.trim(), size = Number(key.split(" ")[0]);
  if (r.code !== 0 || !key || !Number.isSafeInteger(size) || size < 0) throw new Error("Could not read file information");
  return { key, size };
}

// One Core request for all the pictures, in argument order. Missing files keep their slot.
export async function markdownImageStamps(folder, paths, on) {
  const script = `${PROJECT_ROOT}
${FILE_STAMP}
shift
for path do
  if project_file "$path" 2>/dev/null && key=$(file_stamp "$file"); then
    printf '%s\\n' "$key"
  else
    printf '%s\\n' missing
  fi
done`;
  const keys = (await checked("sh", ["-c", script, "markdown-image-stamps", folder, ...paths], { on, timeout: 5000 })).split("\n");
  if (keys.length !== paths.length) throw new Error("Could not check Markdown images");
  return keys;
}

const windows = () => app()?.platform === "windows";
async function desktopPath(path) {
  if (!path.startsWith("/")) return path;
  const host = await checked("wslpath", ["-w", path], { timeout: 5000 });
  if (!host) throw new Error("Could not resolve the Windows path");
  return host;
}
const literal = path => "'" + path.replace(/['‘’‚‛]/g, "$&$&") + "'";
function powershell(script, timeout = 5000) {
  return checked("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + script], { timeout });
}

export async function openExternal(path, on) {
  if (!["sheet", "document", "pdf"].includes(format(path))) throw new Error("Unsupported document");
  if (on) {
    // Keep an explicitly opened SSH copy until normal cache pruning.
    const dir = await directory();
    const copy = dir + "/copy." + path.split(".").pop().toLowerCase();
    try {
      await stage(path, on, await stamp(path, on), copy);
      return await openExternal(copy, null);
    } catch (e) { await discard(dir); throw e; }
  }
  if (windows()) return powershell("Invoke-Item -LiteralPath " + literal(await desktopPath(path)));
  return checked(app()?.platform === "macos" ? "open" : "xdg-open", [path]);
}

function cacheRoot() { return `${appHome()}/data/file-editor-preview`; }

export async function directory(run = exec) {
  const root = cacheRoot();
  await mkdir(root, { recursive: true });
  if (windows()) {
    const dir = root + "/preview." + Date.now() + "-" + Math.random().toString(36).slice(2);
    await mkdir(dir);
    return dir;
  }
  return checked("mktemp", ["-d", `${root}/preview.XXXXXXXX`], { timeout: 3000 }, run);
}

export async function discard(dir) {
  if (!dir) return;
  if (windows()) {
    // A PDF cache contains the staged copy and the remaining pages. Avoid
    // starting PowerShell for every PDF tab close or failed preview.
    try {
      const files = await readdir(dir);
      await Promise.all(files.map(name => removePage(dir + "/" + name)));
      await rmdir(dir);
      return;
    } catch {
      return powershell("Remove-Item -LiteralPath " + literal(dir) + " -Recurse -Force").catch(() => {});
    }
  }
  await exec("rm", ["-rf", "--", dir], { timeout: 3000 }).catch(() => {});
}

export async function removePage(file) {
  if (file) await unlink(file).catch(() => {});
}

let pruned = false;
async function pruneWindows() {
  const root = cacheRoot(), cutoff = Date.now() - 2 * 86400000;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^(?:preview|worker)\.(\d{13})-[a-z0-9]+$/.exec(entry.name);
    if (match && Number(match[1]) < cutoff && entry.isDirectory()) await discard(root + "/" + entry.name);
  }
}
export function prune() {
  if (pruned) return;
  pruned = true;
  if (windows()) {
    pruneWindows().catch(() => {});
    return;
  }
  exec("find", [cacheRoot(), "-mindepth", "1", "-maxdepth", "1", "-type", "d",
    "-name", "preview.*", "-mtime", "+1", "-exec", "rm", "-rf", "--", "{}", "+"], { timeout: 3000 }).catch(() => {});
}

// The core caps stdout at 8 MiB. Redirect bounded chunks straight into the local file,
// keeping binary bytes out of Herdr's text API.
async function stage(path, on, info, destination) {
  if (info.size > MAX_BYTES) throw new Error("This file exceeds the 50 MiB preview limit");
  const script = `set -e
if [ -z "$1" ]; then
  exec head -c "$4" "$2" > "$3"
fi
: > "$3"
blocks=$((($4 + 1048575) / 1048576))
offset=0
while [ "$offset" -lt "$blocks" ]; do
  hc exec --on "$1" --timeout 25 -- dd "if=$2" bs=1048576 "skip=$offset" count=4 >> "$3"
  offset=$((offset + 4))
done`;
  if (windows() && !on) await powershell("Copy-Item -LiteralPath " + literal(await desktopPath(path)) + " -Destination " + literal(destination), 10000);
  else await checked("sh", ["-c", script, "preview-copy", on ?? "", path, destination, String(info.size + 1)], { timeout: on ? 30000 : 10000 }, (_, args, options) => sh(args, options));
  if ((await stamp(destination, null))?.size !== info.size || (await stamp(path, on))?.key !== info.key) {
    throw new Error("The file changed while copying. Try again.");
  }
}

function asset(path) { return path.slice(appHome().length + 1); }

let idle;
const imageCache = () => idle ??= new ImageCache(discard);
const closingPdfs = new Map();

export async function releaseMedia(media) {
  if (media.kind !== "pdf") return imageCache().put(media);
  const job = releasePdf(media);
  closingPdfs.set(media.cacheKey, job);
  try { await job; }
  finally { if (closingPdfs.get(media.cacheKey) === job) closingPdfs.delete(media.cacheKey); }
}

async function releasePdf(media) {
  // The tab can close while its last batch is being written. Wait for the
  // renderer to close its handles and inspect the completed slots afterwards.
  const pending = [...media.cache.values()].filter(tile => tile?.then);
  if (pending.length) await Promise.all(pending.map(job => job.catch(() => {})));
  // Keep only finished PNGs, never the PDF itself or a running renderer.
  // Charge every page and thumbnail to the existing shared image budget.
  const tiles = [...media.cache.values()];
  if (!media.cache.get(1)?.asset || tiles.some(tile => !tile.asset)) return discard(media.dir);
  if (!media.restore || media.restore.task) {
    try { await unlink(media.source); }
    catch { return discard(media.dir); }
  }
  const bytes = tiles.reduce((sum, tile) => sum + tile.width * tile.height * 4, 0);
  imageCache().put(media, bytes);
}

function sameVersion(media, info) {
  return info && media.key === info.key && (!media.info?.identity || media.info.identity === info.identity);
}

export async function readMedia(path, on, kind, info, previous, page, force = false, cx) {
  const localImage = kind === "image" && !on && windows();
  const localPdf = kind === "pdf" && !on && windows();
  const cacheKey = (localImage || localPdf) && JSON.stringify([settings()?.wsl || "", path]);
  if (localPdf && !previous && closingPdfs.has(cacheKey)) await closingPdfs.get(cacheKey);
  if (force && cacheKey) imageCache().drop(cacheKey);
  if (cacheKey && !force && !previous) {
    const cached = imageCache().take(cacheKey);
    if (cached) {
      try {
        if (localImage) {
          if (info === undefined) info = await stamp(path, on);
          if (sameVersion(cached, info) && await exists(cached.file)) return cached;
        } else if (info === undefined || sameVersion(cached, info)) {
          const [version, entries] = await Promise.all([
            info ?? stamp(path, on, exec, cx), readdir(cached.dir).catch(() => []),
          ]);
          info = version;
          const files = new Set(entries);
          if (sameVersion(cached, info) && [...cached.cache.values()].every(tile => files.has(tile.file.slice(cached.dir.length + 1)))) {
            // A page jump makes a shallow copy of media. Keep one restore
            // task for the whole revision, including its thumbnail queue.
            return await pdfPage({ ...cached, restore: {} }, page, cx);
          }
        }
      } catch (error) {
        await discard(cached.dir);
        throw error;
      }
      await discard(cached.dir);
    }
  }
  // A null stamp means the file disappeared. An omitted stamp on first open
  // lets the Windows reader check the file while it is open for decoding.
  if (info === null || (!localImage && !localPdf && !info)) throw new Error("This file is no longer there");
  if (format(path) !== kind) throw new Error("The file type changed. Close and reopen it.");
  if (!force && previous && sameVersion(previous, info) && previous.kind === kind && previous.path === path &&
      (!localImage || (previous.cacheKey === cacheKey && await exists(previous.file)))) {
    if (previous.pages && previous.page !== page) return pdfPage(previous, page, cx);
    return previous;
  }
  if (info?.size > MAX_BYTES) throw new Error("This file exceeds the 50 MiB preview limit");
  const dir = await directory();
  try {
    if (localImage) {
      let image;
      try {
        // GPUI cannot report a failed image load. Explicit Reload always
        // runs the full decoder, even if the original passed our fast checks.
        if (!force && !path.startsWith("/") && /\.(png|jpe?g)$/i.test(path)) {
          image = await nativeSnapshot(helper(), path, dir, info, exec, MAX_BYTES);
          if (image?.info === null) throw new Error("This file is no longer there");
        }
        image ??= await windowsImage(path, dir, info, FILE_STAMP, exec, MAX_BYTES, force);
      } finally {
        if (path.startsWith("/")) await removePage(dir + "/source");
      }
      if (image) {
        const file = dir + (image.ext === "jpg" ? "/image.jpg" : "/image.png");
        return { ...image, cacheKey, file, asset: asset(file), dir, key: image.info.key, kind, path };
      }
      // Don't copy a rejected file a second time if there is no other decoder.
      await checked("magick", ["-version"], { timeout: 3000 }).catch(() => {
        throw new Error("This image is damaged or its format is unsupported");
      });
      info ??= await stamp(path, on);
      if (!info) throw new Error("This file is no longer there");
    }
    const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
    const source = `${dir}/file.${extension}`;
    const opened = localPdf ? await openLocalPdf(path, source, info, page, FILE_STAMP, MAX_BYTES, cx) : null;
    if (opened) info = opened.info;
    else {
      info ??= await stamp(path, on);
      if (!info) throw new Error("This file is no longer there");
      await stage(path, on, info, source);
    }
    if (kind !== "image") {
      const base = { dir, info, key: info.key, kind, path };
      const result = await documentPreview(kind, dir, source, ({ first, ...pdf }) => {
        const cache = new Map();
        if (first) cache.set(first.page, { ...first, asset: asset(first.file) });
        return pdfPage({ ...base, ...pdf, cache, cacheKey: localPdf && pdf.renderer === "pdfium" && cacheKey }, page, cx);
      }, stamp, page, opened);
      return { ...base, ...result };
    }
    const renderDir = localImage && path.startsWith("/")
      ? await checked("wslpath", ["-u", hostPath(dir)], { timeout: 5000 }) : dir;
    const image = await raster(source, dir, localImage ? INLINE_FORMAT[extension] : null, exec, renderDir);
    if (localImage) await removePage(source);
    return { ...image, cacheKey, dir, key: info.key, info, kind, path };
  } catch (error) {
    await discard(dir);
    throw error;
  }
}

export async function readMarkdownImage(folder, path, on, current, deadline) {
  if (format(path) !== "image") throw new Error("Only raster files can be previewed inline");
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const run = (command, args, options) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (!current() || remaining < 1) throw new Error("Image preview ended");
    return exec(command, args, { ...options, timeout: Math.min(remaining, options.timeout) });
  };
  const dir = await directory(run);
  let retained = false;
  try {
    if (!current()) return null;
    const source = `${dir}/file.${extension}`;
    const copy = `if [ -n "$1" ]; then
  exec hc exec --on "$1" --timeout 12 -- sh -c "$2" markdown-image "$3" "$4" "$6" > "$5"
else
  exec sh -c "$2" markdown-image "$3" "$4" "$6" > "$5"
fi`;
    const r = await run("sh", ["-c", copy, "markdown-image-copy", on ?? "", PROJECT_IMAGE, folder, path, source,
      String(MAX_INLINE_BYTES + 1)], { timeout: on ? 15000 : 5000 });
    if (r.code !== 0) throw new Error("Image is missing, unreadable, or outside the document's project");
    if (!current()) return null;
    if ((await stamp(source, null, run))?.size > MAX_INLINE_BYTES) {
      throw new Error("This image exceeds the 8 MiB inline preview limit");
    }
    if (!current()) return null;
    const media = await raster(source, dir, INLINE_FORMAT[extension], run);
    if (!current()) return null;
    await unlink(source);
    if (!current()) return null;
    retained = true;
    return { ...media, dir };
  } finally {
    if (!retained) await discard(dir);
  }
}

export function retryTools() { forgetTools(); }

async function pdfPage(media, requested = 1, cx) {
  const page = Math.max(1, Math.min(media.pages, requested));
  if (media.cache.get(page)?.failed) media.cache.delete(page);
  const rendered = await pageImage(media, page, false, cx);
  return { ...media, ...rendered, page, loading: false, wanted: [] };
}

// The idle cache owns only finished PNGs. Restore the source once, and
// require the original version again before rendering any missing tiles.
async function restorePdf(media, cx) {
  const copy = await (media.restore.task ??= openLocalPdf(media.path, media.source, media.info, null, FILE_STAMP, MAX_BYTES, cx));
  if (copy?.tool !== media.tool) throw new Error("PDF renderer changed. Refresh the preview.");
}

// A revision owns one cache. The scrolling frame and page buttons share renders.
let serial = 0;
function thumbnailBatch(media, keys, cx) {
  const items = keys.map(key => ({ page: -key, file: media.dir + "/page-" + key + "-" + (++serial) + ".png" }));
  const job = (async () => {
    if (media.restore) await restorePdf(media, cx);
    return renderThumbnails(media, items, cx);
  })().catch(() => []);
  // Reserve every slot synchronously. A jump may start another queue on
  // this revision while the renderer is still filling the current strip.
  items.forEach(({ file }, i) => {
    const key = keys[i];
    media.cache.set(key, job.then(sizes => {
      const result = sizes[i] ? { file, asset: asset(file), ...sizes[i] } : { failed: true };
      if (!sizes[i]) removePage(file);
      media.cache.set(key, result);
      return result;
    }));
  });
  return media.cache.get(keys[0]);
}

export async function pageImage(media, page, thumb = false, cx) {
  const key = thumb ? -page : page;
  const cache = media.cache;
  if (cache.has(key)) return cache.get(key);
  if (thumb && media.renderer === "pdfium") {
    const more = media.wanted.filter(k => k < 0 && k !== key && !cache.has(k)).slice(0, 5);
    if (more.length) return thumbnailBatch(media, [key, ...more], cx);
  }
  const prefix = media.dir + "/page-" + key + "-" + (++serial);
  const file = prefix + ".png";
  const job = (async () => {
    try {
      if (media.restore) await restorePdf(media, cx);
      const dimensions = await renderPage(media, page, prefix, thumb ? 160 : 1800, cx);
      const result = { file, asset: asset(file), ...(dimensions ?? await pngSize(file)) };
      cache.set(key, result);
      return result;
    } catch (e) {
      cache.delete(key);
      await removePage(file);
      throw e;
    }
  })();
  cache.set(key, job);
  return job;
}

async function pngSize(file, run = exec) {
  const header = windows()
    ? await powershell("$s=[IO.File]::OpenRead(" + literal(file) + "); try { $b=New-Object byte[] 24; [void]$s.Read($b,0,24); $b -join ' ' } finally { $s.Dispose() }")
    : await checked("od", ["-An", "-tu1", "-N24", file], { timeout: 3000 }, run);
  const bytes = header.split(/\s+/).map(Number);
  const size = at => bytes.slice(at, at + 4).reduce((value, byte) => 256 * value + byte, 0);
  const width = size(16), height = size(20);
  if (bytes.length !== 24 || bytes.slice(0, 8).join(",") !== "137,80,78,71,13,10,26,10" ||
      bytes.slice(12, 16).join(",") !== "73,72,68,82" || !width || !height) {
    throw new Error("The preview renderer did not produce a usable PNG");
  }
  return { width, height };
}

async function raster(source, dir, inlineFormat = null, run = exec, renderDir = dir) {
  // Header-only probes can succeed for broken images. Decode to a bounded PNG before
  // giving anything to GPUI, whose image element has no load/error callback.
  const file = `${dir}/image.png`;
  const first = `${inlineFormat ? inlineFormat + ":" : ""}${renderDir}${source.slice(dir.length)}[0]`;
  const sizeLimit = (width, height) => {
    if (inlineFormat && width * height > MAX_INLINE_PIXELS) throw new RangeError("This image is too large to decode inline");
  };
  if (app()?.platform === "macos") {
    try {
      const output = await checked("sips", ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", source], { timeout: 4000 }, run);
      const width = Number(/pixelWidth:\s*(\d+)/.exec(output)?.[1]);
      const height = Number(/pixelHeight:\s*(\d+)/.exec(output)?.[1]);
      const detected = /format:\s*(\w+)/.exec(output)?.[1];
      if (width && height && (!inlineFormat || detected === inlineFormat)) {
        sizeLimit(width, height);
        const resize = Math.max(width, height) > 2400 ? ["-Z", "2400"] : [];
        await checked("sips", ["-s", "format", "png", ...resize, source, "--out", file], { timeout: 8000 }, run);
        const { width: displayWidth, height: displayHeight } = await pngSize(file, run);
        return { file, asset: asset(file), width, height, displayWidth, displayHeight };
      }
    } catch (error) {
      if (error instanceof RangeError) throw error;
      // Use ImageMagick for formats this macOS version cannot decode.
    }
  }
  const limits = inlineFormat ? ["-limit", "memory", "256MiB", "-limit", "map", "256MiB", "-limit", "disk", "0"] : [];
  try {
    const output = await checked("magick", ["identify", ...limits, "-ping", "-format", "%w %h", first], { timeout: 4000 }, run);
    const [width, height] = output.split(/\s+/).map(Number);
    if (!width || !height) throw new Error("Missing image dimensions");
    sizeLimit(width, height);
    await checked("magick", [...limits, first, "-resize", "2400x2400>", renderDir + "/image.png"], { timeout: 8000 }, run);
    const { width: displayWidth, height: displayHeight } = await pngSize(file, run);
    return { file, asset: asset(file), width, height, displayWidth, displayHeight };
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new Error("This image could not be decoded");
  }
}

export function svgDimensions(text) {
  const root = /<svg\b([^>]*?)>/i.exec(text)?.[1];
  if (!root) return null;
  const length = name => {
    const value = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])([^"']+)\\1`, "i").exec(root)?.[2];
    return /^\d*\.?\d+(?:px)?$/i.test(value ?? "") ? Number.parseFloat(value) : null;
  };
  const width = length("width"), height = length("height");
  if (width && height) return { width, height };
  const box = /(?:^|\s)viewBox\s*=\s*(["'])([^"']+)\1/i.exec(root)?.[2].trim().split(/[\s,]+/).map(Number);
  return box?.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0
    ? { width: box[2], height: box[3], viewBox: true } : null;
}

function htmlHelper() { return `${appHome()}/mods/file-editor/html-preview.py`; }

function python(args, timeout) {
  return checked("python3", [htmlHelper(), ...args], { timeout });
}

export async function readTextPreview(kind, path, on, text) {
  const dir = await directory();
  try {
    if (kind === "svg") {
      const file = `${dir}/image.svg`;
      await writeFile(file, text);
      return { dir, asset: asset(file), ...svgDimensions(text) };
    }
    const input = `${dir}/source.html`, output = `${dir}/page.png`;
    await writeFile(input, text);
    const dimensions = await python(["snapshot", path, on ?? "", input, dir, home()], 35000);
    return { dir, asset: asset(output), ...JSON.parse(dimensions) };
  } catch (error) {
    await discard(dir);
    throw error;
  }
}

export async function openBrowser(path, on) {
  return python(["browser", path, on ?? ""], 12000);
}

export function textInfo(text) {
  const endings = text.match(/\r\n|\n|\r/g) ?? [];
  const kinds = new Set(endings);
  const eol = kinds.size > 1 ? "Mixed line endings" : ({ "\r\n": "CRLF", "\n": "LF", "\r": "CR" })[endings[0]];
  const pairs = text.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0;
  return { lines: endings.length + 1, chars: text.length - pairs, eol };
}

export function fileSize(size) {
  if (size < 1024) return `${size} B`;
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = size / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${Number(value.toFixed(value < 10 ? 1 : 0))} ${units[unit]}`;
}

// Keep rendering bounded. Count the whole input and retain one page's worth of cells.
// Quoted newlines, escaped quotes, BOM, and empty trailing fields are all CSV data.
export const CSV_ROWS = 50, CSV_COLS = 24;

function delimiter(text) {
  let quoted = false;
  const counts = new Map([[",", 0], [";", 0], ["\t", 0]]);
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (quoted) continue;
    if (ch === "\n" || ch === "\r") break;
    if (counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

export function csv(text, page, columnPage = 0, fixedSeparator) {
  const rows = [];
  const start = page * CSV_ROWS, firstColumn = columnPage * CSV_COLS;
  const bom = text.charCodeAt(0) === 0xFEFF ? 1 : 0, separator = fixedSeparator ?? delimiter(text.slice(bom));
  let cells = [], rowCount = 0, columns = 0, col = 0, from = bom;
  let quoted = false, clipped = false, open = false;
  const visible = () => rowCount >= start && rowCount < start + CSV_ROWS;
  const endCell = end => {
    if (visible() && col >= firstColumn && col < firstColumn + CSV_COLS) {
      // At most twice the display length is needed even if every quote was escaped.
      const sample = csvValue(text.slice(from, Math.min(end, from + 1004)));
      if (sample.length > 500) clipped = true;
      cells.push({ start: from, end, display: sample.slice(0, 500).replace(/[\uD800-\uDBFF]$/, "") });
    }
    col++;
  };
  const endRow = end => {
    endCell(end);
    if (visible()) rows.push({ cells, end, columns: col });
    columns = Math.max(columns, col);
    rowCount++; col = 0; cells = []; open = false;
  };
  for (let i = bom; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      }
    } else if (ch === '"' && i === from) {
      quoted = true; open = true;
    } else if (ch === separator) {
      endCell(i); from = i + 1; open = true;
    } else if (ch === "\n" || ch === "\r") {
      endRow(i);
      if (ch === "\r" && text[i + 1] === "\n") i++;
      from = i + 1;
    } else open = true;
  }
  if (open) endRow(text.length);
  return { rows, rowCount, columns, clipped, unclosed: quoted, separator };
}

export function csvValue(raw) {
  if (!raw.startsWith('"')) return raw;
  // Strip only the opening quote and the first unescaped closing quote.
  // This also shows an unclosed or nonstandard field without hiding its content.
  let closed = false;
  return raw.slice(1).replace(/""|"/g, match => {
    if (closed) return match;
    if (match === '""') return '"';
    closed = true;
    return "";
  });
}

// A preview edit is a single source replacement. Do not reserialize other fields, line endings
// or the BOM. Missing cells in a short row are added only as far as the edited column.
export function csvEdit(text, row, cell, column, separator, value) {
  const raw = cell ? text.slice(cell.start, cell.end) : "";
  if (value === csvValue(raw)) return null;
  const quoted = !value || raw.startsWith('"') || /[,;\t"\r\n]/.test(value);
  const insert = (cell ? "" : separator.repeat(column + 1 - row.columns))
    + (quoted ? '"' + value.replace(/"/g, '""') + '"' : value);
  return { range: { start: cell?.start ?? row.end, end: cell?.end ?? row.end }, insert };
}

// Reuse the CSV grid without ever creating an editable document. LibreOffice
// exports comma-delimited CSV. The two Python readers return positional cells.
export function sheetPage(sheet, page, columnPage) {
  if (sheet.csv != null) return csv(sheet.csv, page, columnPage, ",");
  const first = page * CSV_ROWS, col = columnPage * CSV_COLS;
  const rows = sheet.rows.slice(first, first + CSV_ROWS).map(row => ({
    cells: row.slice(col, col + CSV_COLS).map(display => ({ display })),
  }));
  const columns = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
  return { rows, rowCount: sheet.rows.length, columns };
}
