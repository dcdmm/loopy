import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "./mod-view.mjs";

const source = name => new URL(`../mods/file-explorer/${name}.js`, import.meta.url);
const host = exec => functionsFrom(source("wsl-files"), { exec },
  ["SEQUENCE", "readWindowsClipboard", "readClipboard", "saveClipboardImage"]);
const ok = stdout => ({ code: 0, stdout });

test("only a standalone valid image revision is accepted, without translating nonexistent paths", async () => {
  let reply;
  const calls = [];
  const h = host(async name => { calls.push(name); return ok(JSON.stringify(reply)); });
  reply = { imageToken: "4294967295" };
  for (const read of [h.readWindowsClipboard, () => h.readClipboard("Ubuntu")]) {
    const image = await read();
    assert.equal(image.imageToken, reply.imageToken);
    assert.equal(image.paths.length, 0);
  }
  assert.deepEqual(calls, ["powershell.exe", "powershell.exe"]);
  for (reply of [{ imageToken: "0" }, { imageToken: "3;4" }, { imageToken: "4294967296" },
    { imageToken: 2 }, { imageToken: "1", paths: [] }]) {
    assert.ok((await h.readWindowsClipboard()).error);
  }
  const count = calls.length;
  for (const token of ["", "0", "1;exit", "4294967296"]) {
    assert.ok((await h.saveClipboardImage(token, "C:/project")).error);
  }
  assert.equal(calls.length, count);
});

test("only valid local destinations can receive screenshots, including the target of a WSL paste", async () => {
  const calls = [];
  const wslFiles = host(async (name, args) => {
    calls.push([name, ...args]);
    return name === "sh" ? ok("\\\\wsl.localhost\\Ubuntu\\home\\demo\\src\0") : ok("image-1.png");
  });
  const ops = functionsFrom(source("ops"), {
    wslFiles, window: () => ({ platform: "windows" }), settings: () => ({ wsl: "Ubuntu" }),
  }, ["pasteImage"]);
  const request = { root: "/home/demo", to: "src" };
  for (const change of [{ on: "remote" }, { to: "../src" }, { to: "/tmp" }, { root: "relative" }]) {
    assert.ok((await ops.pasteImage({ ...request, ...change }, "27")).error);
  }
  assert.equal(calls.length, 0);
  assert.equal((await ops.pasteImage(request, "27")).name, "image-1.png");
  assert.deepEqual(calls[0].slice(3), ["loopy-paths", "-w", "/home/demo/src"]);
  assert.equal(calls[1][0], "powershell.exe");
  const changed = await ops.pasteImage(request, "27", () => false);
  assert.match(changed.error, /destination changed/);
  assert.deepEqual(calls.map(c => c[0]), ["sh", "powershell.exe", "sh"]);
  assert.ok(calls[1].at(-1).includes("\\\\wsl.localhost\\Ubuntu\\home\\demo\\src"));
});

// Run the real Windows PNG encoder with a private WinForms DataObject.
// Interop is opt-in so ordinary Linux test runs do not require Windows.
const windows = process.platform === "win32";
const wsl = process.platform === "linux" && process.env.WSL_DISTRO_NAME && process.env.LOOPY_TEST_WSL_INTEROP === "1";
test("in-memory WinForms screenshots encode to PNG without overwrites or lingering staging files",
  { skip: !windows && !wsl }, async t => {
    const root = mkdtempSync(join(tmpdir(), "loopy 图 'test' $ "));
    t.after(() => {
      for (const name of ["image.png", "image-1.png", "image-2.png"]) {
        try { unlinkSync(join(root, name)); } catch (e) { if (e.code !== "ENOENT") throw e; }
      }
      rmdirSync(root);
    });
    let revision = 517, includeFiles = false;
    const run = (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000, cwd: root });
      assert.ifError(r.error);
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const commands = [];
    const h = host(async (name, args) => {
      const argv = Array.from(args);
      if (wsl && name === "sh") {
        assert.deepEqual(argv.slice(2), ["loopy-paths", "-w", root]);
        return run(name, argv);
      }
      assert.equal(name, "powershell.exe");
      const script = argv.pop().replace(h.SEQUENCE, "")
        .replaceAll("[System.Windows.Forms.Clipboard]::GetDataObject()", "$mock")
        .replaceAll("[Loopy.Clipboard]::GetClipboardSequenceNumber()", `([uint32]${revision})`);
      assert.doesNotMatch(script, /clipboard|dllimport|user32|powershell|cmd\.exe/i);
      assert.match(script, /\$data = \$mock/);
      const setup = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
$mock = [System.Windows.Forms.DataObject]::new()
$bitmap = [Drawing.Bitmap]::new(7, 5)
$bitmap.SetPixel(3, 2, [Drawing.Color]::Red)
$mock.SetImage($bitmap)
${includeFiles ? "$files = New-Object System.Collections.Specialized.StringCollection; [void]$files.Add('C:\\existing.png'); $mock.SetFileDropList($files)" : ""}
`;
      const result = run(name, [...argv, setup + script]);
      commands.push(result);
      return result;
    });
    const distro = wsl ? process.env.WSL_DISTRO_NAME : null;
    const save = () => h.saveClipboardImage("517", root, distro);
    const image = await h.readWindowsClipboard();
    assert.equal(image.imageToken, "517", JSON.stringify({ image, commands }));
    assert.equal((await save()).name, "image.png", JSON.stringify(commands));
    const png = readFileSync(join(root, "image.png"));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), 7);
    assert.equal(png.readUInt32BE(20), 5);
    writeFileSync(join(root, "image-1.png"), "keep");
    assert.equal((await save()).name, "image-2.png", JSON.stringify(commands));
    assert.equal(readFileSync(join(root, "image-1.png"), "utf8"), "keep");
    assert.deepEqual(readFileSync(join(root, "image.png")), png);
    revision++;
    assert.match((await save()).error, /clipboard changed/);
    includeFiles = true;
    assert.deepEqual(Array.from((await h.readWindowsClipboard()).paths), ["C:\\existing.png"]);
    assert.deepEqual(readdirSync(root).sort(), ["image-1.png", "image-2.png", "image.png"]);
  });
