// All conversions run on a private staged copy. Only a deliberate Open externally
// hands the source file to the desktop. No package installation or cloud services.
import { appHome, exec, settings, window as app } from "herdr";
import { mkdir, writeFile, readdir, readFile } from "fs/promises";
import { hostPath } from "./windows-image.js";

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

export function forgetTools() { found.clear(); }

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

// Herdr's home and staged assets are on Windows even when exec runs in WSL.
// Resolve the executable for the active host, but give it Windows arguments.
async function pdfiumTool() {
  const name = "loopy/pdf/loopy-pdf.exe", key = "pdfium:" + (wsl() || "windows");
  if (found.has(key)) return found.get(key);
  const { files } = JSON.parse(await readFile(appHome() + "/.loopy-files.json", "utf8"));
  const expected = files?.[name];
  if (!/^[a-f0-9]{64}$/.test(expected)) return null;
  const path = hostPath(appHome() + "/" + name);
  const tool = wsl() ? await guestPath(path) : path;
  // Hash outside the UI runtime. The helper verifies its adjacent DLL before loading.
  const output = wsl()
    ? await run("sh", ["-c", 'sha256sum < "$1"', "loopy-pdf-check", tool], 5000)
    : await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "(Get-FileHash -Algorithm SHA256 -LiteralPath '" + tool.replace(/['‘’‚‛]/g, "$&$&") + "').Hash"], 5000);
  if (output.trim().split(/\s+/)[0].toLowerCase() !== expected) return null;
  found.set(key, tool);
  return tool;
}

// Use the same verified program for native version checks. There is no DLL
// load in snapshot mode, including for periodic checks of an open PDF.
export async function nativePdfSnapshot(path, destination) {
  const tool = await pdfiumTool().catch(() => null);
  if (!tool) return undefined;
  const args = ["--snapshot", hostPath(path)];
  if (destination) args.push(hostPath(destination));
  const r = await exec(tool, args, { timeout: 10000 }).catch(() => null);
  if (!r) return undefined;
  if (r.code === 20) return null;
  if (r.code === 17) throw new Error("The file changed while copying. Try again.");
  // A rejected bounded copy must not be replayed as an unbounded Copy-Item.
  if (r.code === 10) throw new Error("Could not read the PDF or create its preview copy");
  const key = r.stdout.trim();
  if (r.code !== 0 || !/^\d+ \d+$/.test(key)) return undefined;
  return { key, size: Number(key.split(" ")[0]) };
}

export async function renderPage(media, page, prefix, edge) {
  const n = String(page), size = String(edge);
  if (media.renderer === "pdfium") {
    const result = await run(media.tool, [hostPath(media.source), n, size, hostPath(prefix + ".png")]);
    const [width, height, extra] = result.trim().split(/\s+/).map(Number);
    if (extra !== undefined || !Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) < 1 ||
        Math.max(width, height) !== edge) throw new Error("Invalid PDF page dimensions");
    return { width, height };
  }
  if (media.guestDir) prefix = media.guestDir + prefix.slice(media.dir.length);
  if (media.renderer === "mutool") {
    await run("mutool", ["draw", "-q", "-w", size, "-h", size, "-o", prefix + ".png", media.source, n]);
  } else {
    await run("pdftoppm", ["-f", n, "-l", n, "-scale-to", size, "-singlefile", "-png", media.source, prefix]);
  }
}

async function paged(source, start) {
  let message = "Cannot preview this PDF. Open it externally.";
  if (app()?.platform === "windows") {
    try {
      const tool = await pdfiumTool();
      if (tool) {
        const r = await exec(tool, [hostPath(source)], { timeout: 15000 });
        if (r.code === 12) message = "This PDF is protected. Open it externally to unlock it.";
        if (r.code === 13) message = "Cannot read this PDF. The file may be damaged.";
        const pages = Number(r.stdout.trim());
        if (r.code === 0 && Number.isSafeInteger(pages) && pages > 0)
          return await start({ source, renderer: "pdfium", tool, pages });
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

export async function documentPreview(kind, dir, source, start, stamp) {
  if (kind === "pdf") return paged(source, start);
  if (kind === "sheet") return workbook(dir, source, stamp);
  try {
    await office(dir, source, false);
    return await paged(dir + "/file.pdf", start);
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
