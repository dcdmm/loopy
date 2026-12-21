import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { functionsFrom } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const request = { op: "clip", root: "C:/repo", paths: ["it's 中文 $x.txt"], cut: true };
const paths = ["C:\\repo\\it's 中文 $x.txt"];
const success = stdout => ({ code: 0, stdout });
function fixture(...results) {
  const scripts = [];
  const exec = async (_, args) => { scripts.push(args.at(-1)); return results.shift(); };
  const wslFiles = functionsFrom(source("wsl-files"), { exec }, ["CUT_WRITE", "cutResult", "readWindowsClipboard", "SEQUENCE"]);
  const ops = functionsFrom(source("ops"), {
    window: () => ({ platform: "windows" }), settings: () => ({}), exec, wslFiles,
  }, ["perform", "clipboardFiles"]);
  return { ...ops, scripts, wslFiles };
}

test("native cuts use a private marker and the system revision, ordinary copies do not", async () => {
  const h = fixture(success("4294967295"), success(JSON.stringify({ paths, cutToken: "4294967295" })),
    success("true"), success(JSON.stringify(paths)));
  const cut = await h.perform(request);
  const got = await h.clipboardFiles(null);
  assert.equal(cut.cutToken, "4294967295");
  assert.equal(got.cutToken, cut.cutToken);
  assert.deepEqual(Array.from(got.paths), paths);
  assert.match(h.scripts[0], /Loopy\.Files\.Cut/);
  assert.doesNotMatch(h.scripts[0], /Preferred DropEffect/);
  assert.match(h.scripts[1], /GetDataPresent/);
  assert.doesNotMatch(h.scripts[1], /\.GetData\(/);
  assert.equal((await h.perform({ ...request, cut: false })).cutToken, undefined);
  assert.doesNotMatch(h.scripts[2], /Loopy\.Files\.Cut|GetClipboardSequenceNumber/);
  assert.equal((await h.clipboardFiles(null)).cutToken, undefined);
});

test("invalid clipboard revisions, paths and partial selections cannot authorize a cut", async () => {
  for (const cutToken of ["", "0", "-1", "4294967296", "true", "1\n2"]) {
    const h = fixture(success(cutToken), success(JSON.stringify({ paths, cutToken })));
    assert.ok((await h.perform(request)).error);
    assert.ok((await h.clipboardFiles(null)).error);
  }
  const h = fixture(success(JSON.stringify({ paths: [...paths, "relative"], cutToken: "51" })));
  assert.ok((await h.perform({ ...request, on: "remote" })).error);
  assert.ok((await h.perform({ ...request, paths: ["../outside"] })).error);
  assert.equal(h.scripts.length, 0);
  assert.ok((await h.clipboardFiles(null)).error);
});

test("PowerShell round trips a marked WinForms DataObject in memory only", { skip: process.platform !== "win32" }, async () => {
  const h = fixture(success("517"), success("[]"));
  await h.perform(request);
  await h.clipboardFiles(null);
  const write = h.scripts[0].replace(h.wslFiles.SEQUENCE, "")
    .replace("[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)", "$mock = $data")
    .replace("[Console]::Out.Write([Loopy.Clipboard]::GetClipboardSequenceNumber())", "");
  const read = h.scripts[1].replace(h.wslFiles.SEQUENCE, "")
    .replaceAll("[System.Windows.Forms.Clipboard]::GetDataObject()", "$mock")
    .replaceAll("[Loopy.Clipboard]::GetClipboardSequenceNumber()", "([uint32]517)");
  const script = write + "\n" + read;
  // Fail closed if production code changes. Never pass a system clipboard
  // call, external script, or native API declaration to this test process.
  assert.doesNotMatch(script, /clipboard|dllimport|user32|powershell|cmd\.exe/i);
  assert.match(script, /\$mock = \$data/);
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    { encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { paths, cutToken: "517" });
});
