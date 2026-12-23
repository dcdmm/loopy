// All conversions run on a private staged copy. Only a deliberate Open externally
// hands the source file to the desktop. No package installation or cloud services.
import { appHome, exec, settings, window as app } from "herdr";
import { mkdir, writeFile, readdir, readFile } from "fs/promises";
import { hostPath } from "./windows-image.js";
import { withPdfWorker, stopPdfWorker } from "./pdf-worker.js";

const found = new Map();
async function find(name, candidates, args) {
  const cached = found.get(name);
  if (cached?.until > Date.now()) return cached.command;
  for (const command of candidates) {
    try {
      const result = await exec(command, args, { timeout: 4000 });
      if (result.code !== 0) continue;
      found.set(name, { command, until: Date.now() + 60000 });
      return command;
    } catch { /* try another location */ }
  }
  found.set(name, { command: null, until: Date.now() + 15000 });
  return null;
}

export function forgetTools() { found.clear(); stopPdfWorker(); }

async function run(command, args, timeout = 15000) {
  const r = await exec(command, args, { timeout });
  if (r.code !== 0) throw new Error("Conversion failed");
  return r.stdout;
}

const wsl = () => app()?.platform === "windows" && settings()?.wsl;
async function guestPath(path) {
  const guest = (await run("wslpath", ["-u", hostPath(path)], 5000)).trim();
  if (!guest.startsWith("/")) throw new Error("Cannot locate the preview in WSL");
  return guest;
}

const pdfKey = () => "pdfium:" + (wsl() || "windows");
async function pdfPin() {
  const name = "loopy/pdf/loopy-pdf.exe";
  const { files } = JSON.parse(await readFile(appHome() + "/.loopy-files.json", "utf8"));
  const expected = files?.[name];
  if (!/^[a-f0-9]{64}$/.test(expected)) return null;
  return { path: hostPath(appHome() + "/" + name), expected };
}

// Herdr's home and staged assets are on Windows even when exec runs in WSL.
// Resolve the executable for the active host, but give it Windows arguments.
async function pdfiumTool() {
  const key = pdfKey();
  if (found.has(key)) return found.get(key);
  const pin = await pdfPin();
  if (!pin) return null;
  const { path, expected } = pin;
  // Hash outside the UI runtime. The helper verifies its adjacent DLL before loading.
  let tool = path;
  if (wsl()) {
    const check = `set -e
tool=$(wslpath -u "$1")
hash=$(sha256sum < "$tool")
[ "\${hash%% *}" = "$2" ] || exit 1
printf '%s' "$tool"`;
    tool = await run("sh", ["-c", check, "loopy-pdf-check", path, expected], 5000);
    if (!tool.startsWith("/")) return null;
  } else {
    // Avoid starting PowerShell on the first open. Only the digest line is
    // language-independent. Some Windows installations disable certutil.
    const output = await run("certutil.exe", ["-hashfile", tool, "SHA256"], 5000).catch(() => "");
    const hash = output.match(/^[a-f0-9]{64}$/im)?.[0] ?? (await run("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
       "(Get-FileHash -Algorithm SHA256 -LiteralPath '" + tool.replace(/['‘’‚‛]/g, "$&$&") + "').Hash"], 5000)).trim();
    if (hash.toLowerCase() !== expected) return null;
  }
  found.set(key, tool);
  return tool;
}

// Periodic checks of an open PDF don't load the DLL or copy the file.
export async function nativePdfSnapshot(path) {
  const tool = await pdfiumTool().catch(() => null);
  if (!tool) return undefined;
  const r = await exec(tool, ["--snapshot", hostPath(path)], { timeout: 10000 }).catch(() => null);
  if (!r) return undefined;
  if (r.code === 20) return null;
  if (r.code === 10) throw new Error("Could not read the PDF");
  const key = r.stdout.trim();
  if (r.code !== 0 || !/^\d+ \d+$/.test(key)) return undefined;
  return { key, size: Number(key.split(" ")[0]) };
}

// User-initiated reads can reuse a live renderer. Never start one for a
// version check, or keep one alive with the editor's periodic file polls.
export async function workerPdfSnapshot(path, cx) {
  const guest = path.startsWith("/");
  return withPdfWorker(cx, async (tool, send, bridge) => {
    if (!tool || (guest && !bridge)) return undefined;
    const r = await send(["--snapshot", guest ? path : hostPath(path)], tool);
    if (r.code === 20) return null;
    const key = r.stdout.trim(), size = Number(key.split(" ")[0]);
    if (r.code === 0 && /^\d+ .+$/.test(key) && Number.isSafeInteger(size)) return { key, size };
  }).catch(() => undefined);
}

const openArgs = (source, page) => ["--open", hostPath(source), String(Math.max(1, page)), hostPath(source + ".png")];

// Linux opens the original WSL file. The stamp on the first line
// confirms the copy completed even if the renderer then rejects the PDF.
const WSL_COPY = `
set -eC
[ -f "$1" ] || exit 20
key=$(file_stamp "$1")
[ -n "$2" ] || { printf '%s\\n' "$key"; exit 0; }
[ -z "$3" ] || [ "$key" = "$3" ] || exit 17
size=\${key%% *}
[ "$size" -le "$4" ] || exit 19
dest=$(wslpath -u "$2")
head -c "$((size + 1))" -- "$1" > "$dest"
[ "$(stat -c %s -- "$dest")" = "$size" ] && [ "$(file_stamp "$1")" = "$key" ] || exit 17
printf '%s\\n' "$key"`;
const WSL_PDF = WSL_COPY + `
if [ -n "$5" ]; then
  shift 4
  exec "$@"
fi`;

// Keep the launching shell blocked on the renderer's pipe, with no polling
// or extra process per idle tick. NUL framing preserves even newlines in names.
// Run the same bounded copy in a subshell so an error only ends that request.
const WSL_BRIDGE = `
limit=$4
coproc PDF { exec "$1" --serve "$2" "$3" "$1" --wsl; }
pid=$PDF_PID
input=\${PDF[0]} output=\${PDF[1]}
while IFS= read -r -d '' -u "$input" file && IFS= read -r -d '' -u "$input" dest; do
  set -- "$file" "$dest" "" "$limit"
  result=$(${WSL_COPY}
  )
  printf '%s %s\\n' "$?" "$result" >&"$output" || break
done
wait "$pid"`;

// A cold WSL open crosses into Linux once. The initial stamp is returned
// with the first worker reply, or on stdout if the checks reject the tool.
const WSL_START = WSL_COPY + `
tool=$(wslpath -u "$5") || exit 21
hash=$(sha256sum < "$tool") || exit 21
[ "\${hash%% *}" = "$6" ] || exit 21
if [ -x /bin/bash ]; then
  exec /bin/bash -p -c "$7" loopy-pdf "$tool" "$8" "$key" "$4"
fi
exec "$tool" --serve "$8" "$key" "$tool"`;

async function wslWorkerOpen(cx, stamp, copy, args) {
  return withPdfWorker(cx, async (tool, send, bridge) => {
    if (!tool) {
      const pin = await pdfPin().catch(() => null);
      if (!pin) return exec("sh", ["-c", stamp + WSL_COPY, ...copy], { timeout: 10000 });
      const key = pdfKey();
      const reply = await send(args, null, dir =>
        exec("sh", ["-c", stamp + WSL_START, ...copy, pin.path, pin.expected, stamp + WSL_BRIDGE, dir], { timeout: 600000 }));
      if (reply.tool) found.set(key, reply.tool);
      return reply;
    }
    if (bridge) return { ...await send([...args, copy[1]], tool), tool };
    const staged = await exec("sh", ["-c", stamp + WSL_COPY, ...copy], { timeout: 10000 });
    if (staged.code !== 0) return staged;
    const reply = await send(args, tool);
    return { code: reply.code, tool, stdout: staged.stdout.trim() + "\n" + reply.stdout };
  });
}

function pdfExec(cx, tool, args) {
  return cx ? withPdfWorker(cx, (_, send) => send(args, tool)) : exec(tool, args, { timeout: 25000 });
}

// A null page restores a cached preview's private copy on its first missing tile.
export async function openLocalPdf(path, source, info, page = 1, fileStamp, limit, cx) {
  const guest = path.startsWith("/");
  const start = cx && guest && wsl() && page !== null;
  const copy = ["loopy-pdf-copy", path, hostPath(source), info?.key ?? "", String(limit)];
  let tool = start ? null : await pdfiumTool().catch(() => null);
  let r;
  if (start) {
    r = await wslWorkerOpen(cx, fileStamp, copy, openArgs(source, page));
    tool = r.tool;
  } else if (guest) {
    const render = tool && page !== null;
    const command = render ? [tool, ...openArgs(source, page)] : [""];
    if (cx && tool && page === null) {
      r = await withPdfWorker(cx, (live, send, bridge) => {
        if (bridge && live === tool) return send(["--snapshot", path, hostPath(source)], tool);
      });
    }
    r ??= await exec("sh", ["-c", fileStamp + WSL_PDF, ...copy, ...command], { timeout: 25000 });
  } else {
    if (!tool) return null;
    const args = page !== null ? [...openArgs(source, page), hostPath(path)] : ["--snapshot", hostPath(path), hostPath(source)];
    r = await pdfExec(cx, tool, args);
  }
  if (r.code === 20) throw new Error("This file is no longer there");
  if (r.code === 17) throw new Error("The file changed while copying. Try again.");
  if (r.code === 19) throw new Error("This file exceeds the 50 MiB preview limit");
  const [key, ...output] = r.stdout.trim().split(/\r?\n/);
  const size = Number(key.split(" ")[0]);
  // Never replay a rejected bounded copy as an unbounded Copy-Item.
  if (!/^\d+ .+/.test(key) || !Number.isSafeInteger(size) || size > limit || (page === null && r.code !== 0))
    throw new Error("Could not read the PDF or create its preview copy");
  if (info && info.key !== key) throw new Error("The file changed while copying. Try again.");
  return { info: { key, size }, tool, code: r.code, stdout: output.join("\n") };
}

function dimensions(output, edge) {
  const [width, height, extra] = output.trim().split(/\s+/).map(Number);
  if (extra !== undefined || !Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) < 1 ||
      Math.max(width, height) !== edge) throw new Error("Invalid PDF page dimensions");
  return { width, height };
}

async function renderPdf(media, args, cx) {
  const r = await pdfExec(media.cacheKey && cx, media.tool, args);
  if (r.code !== 0) throw new Error("Could not render PDF page");
  return r.stdout;
}

export async function renderPage(media, page, prefix, edge, cx) {
  const n = String(page), size = String(edge);
  if (media.renderer === "pdfium") {
    const result = await renderPdf(media, [hostPath(media.source), n, size, hostPath(prefix + ".png")], cx);
    return dimensions(result, edge);
  }
  if (media.guestDir) prefix = media.guestDir + prefix.slice(media.dir.length);
  if (media.renderer === "mutool") {
    await run("mutool", ["draw", "-q", "-w", size, "-h", size, "-o", prefix + ".png", media.source, n]);
  } else {
    await run("pdftoppm", ["-f", n, "-l", n, "-scale-to", size, "-singlefile", "-png", media.source, prefix]);
  }
}

export async function renderThumbnails(media, items, cx) {
  const args = items.flatMap(({ page, file }) => [String(page), hostPath(file)]);
  const output = await renderPdf(media, ["--thumbs", hostPath(media.source), ...args], cx);
  const lines = output.trim().split(/\r?\n/);
  if (lines.length !== items.length) throw new Error("Incomplete thumbnail batch");
  return lines.map(line => line === "0 0" ? null : dimensions(line, 160));
}

async function paged(source, start, requested = 1, opened) {
  let message = "Cannot preview this PDF. Open it externally.";
  if (app()?.platform === "windows") {
    try {
      const tool = opened ? opened.tool : await pdfiumTool();
      if (tool) {
        const r = opened ?? await exec(tool, openArgs(source, requested), { timeout: 15000 });
        if (r.code === 12) message = "This PDF is protected. Open it externally to unlock it.";
        if (r.code === 13) message = "Cannot read this PDF. The file may be damaged.";
        const [count, actual, ...size] = r.stdout.trim().split(/\s+/);
        const pages = Number(count), page = Number(actual);
        if (r.code === 0 && Number.isSafeInteger(pages) && pages > 0 && page === Math.max(1, Math.min(requested, pages))) {
          const first = { page, file: source + ".png", ...dimensions(size.join(" "), 1800) };
          return await start({ source, renderer: "pdfium", tool, pages, first });
        }
      }
    } catch { /* the helper or first page failed, try an installed renderer */ }
  }
  let guestDir;
  if (wsl()) {
    // The optional Poppler and MuPDF executables run inside the selected distro.
    const slash = source.lastIndexOf("/");
    guestDir = await guestPath(source.slice(0, slash));
    source = guestDir + source.slice(slash);
  }
  for (const renderer of ["poppler", "mutool"]) {
    try {
      const poppler = renderer === "poppler";
      const output = poppler ? await run("pdfinfo", [source]) : await run("mutool", ["show", source, "trailer/Root/Pages/Count"]);
      const pages = Number(poppler ? /^Pages:\s*(\d+)/m.exec(output)?.[1] : output.trim());
      if (Number.isSafeInteger(pages) && pages > 0) return await start({ source, renderer, pages, guestDir });
    } catch { /* missing renderer or unreadable first page */ }
  }
  throw new Error(message);
}

async function python(mode, source) {
  const windows = app()?.platform === "windows";
  const command = await find(mode, windows ? ["py", "python", "python3"] : ["python3", "python"],
    ["-E", "-B", "-c", "import sys; sys.path.pop(0); " + (mode === "calamine" ? "import python_calamine; " : "")
      + "sys.exit(sys.version_info < (3, 9))"]);
  if (!command) throw new Error("Python unavailable");
  const helper = appHome() + "/mods/file-editor/document-preview.py";
  return JSON.parse(await run(command, ["-E", "-B", helper, mode, source]));
}

async function office(dir, source, grid) {
  const choices = ["soffice", "libreoffice"];
  if (app()?.platform === "macos") choices.push("/Applications/LibreOffice.app/Contents/MacOS/soffice");
  if (app()?.platform === "windows") choices.push("C:/Program Files/LibreOffice/program/soffice.com",
    "C:/Program Files (x86)/LibreOffice/program/soffice.com");
  const command = await find("office", choices, ["--version"]);
  if (!command) throw new Error("LibreOffice unavailable");

  // A new profile prevents a running desktop session from taking the job.
  // Very High macro security, with no user-trusted document locations.
  const profile = dir + "/profile";
  await mkdir(profile + "/user", { recursive: true });
  await writeFile(profile + "/user/registrymodifications.xcu",
    '<oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting">'
    + '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>');
  const path = profile.replaceAll("\\", "/");
  const uri = (path.startsWith("/") ? "file://" : "file:///") + path.split("/").map((part, i) =>
    !i && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join("/");
  const format = grid ? "csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,true,false,false,-1" : "pdf";
  return run(command, ["-env:UserInstallation=" + uri, "--headless", "--norestore", "--convert-to", format, "--outdir", dir, source], 30000);
}

async function workbook(dir, source, stamp) {
  try { return await python("calamine", source); } catch { /* optional module */ }
  try {
    const log = await office(dir, source, true);
    const files = (await readdir(dir)).filter(f => /^file(?:-.*)?\.csv$/i.test(f));
    // The converter lists the generated files in workbook order. Only use
    // names enumerated in our directory, never paths taken from its log.
    const order = new Map(log.split(/\r?\n/).map((line, i) => [line.split(/[\\/]/).pop(), i]));
    files.sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
    const sheets = [];
    let left = 1024 * 1024;
    for (const file of files.slice(0, 64)) {
      const path = dir + "/" + file;
      left -= (await stamp(path, null)).size;
      if (left < 0) break;
      sheets.push({ name: file.slice(5, -4) || "Sheet", csv: await readFile(path, "utf8") });
    }
    if (sheets.length) return { sheets, clipped: sheets.length < files.length };
  } catch { /* use the portable reader */ }
  if (!source.endsWith(".xls")) {
    try { return await python("portable", source); } catch { /* report options below */ }
  }
  throw new Error("Cannot read this workbook. Install python-calamine or LibreOffice, or open it externally.");
}

export async function documentPreview(kind, dir, source, start, stamp, page, opened) {
  if (kind === "pdf") return paged(source, start, page, opened);
  if (kind === "sheet") return workbook(dir, source, stamp);
  try {
    await office(dir, source, false);
    return await paged(dir + "/file.pdf", start, page);
  } catch { /* text is still useful when conversion or page rendering is unavailable */ }
  if (app()?.platform === "macos" && /\.(docx?|rtf|odt)$/.test(source)) {
    try {
      const text = await run("/usr/bin/textutil", ["-convert", "txt", "-stdout", source]);
      if (text.trim()) return { plain: text.slice(0, 200000), clipped: text.length > 200000 };
    } catch { /* try the portable reader */ }
  }
  if (/\.(docx|odt|pptx|odp)$/.test(source)) {
    try { return await python("portable", source); } catch { /* report options below */ }
  }
  throw new Error("Cannot read this document. Page previews need LibreOffice and Poppler or MuPDF.");
}
