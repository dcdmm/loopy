import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const wsl = process.platform === "linux" && process.env.WSL_DISTRO_NAME;
const enabled = process.env.LOOPY_TEST_WSL_INTEROP === "1" && (wsl || process.platform === "win32");
const source = new URL("../mods/file-explorer/clipboard.cs", import.meta.url);

// Replace the entire native clipboard boundary before compiling. Each invocation
// uses a separate gate whose name selects an in-memory WinForms data object.
const fixture = String.raw`
    static string Gate = Environment.GetEnvironmentVariable("LOOPY_MOCK_GATE") ?? Environment.GetCommandLineArgs()[1];
    static string Mode = Path.GetFileName(Gate);
    static int reads;
    static byte[] payload;
    static byte[] RawPng(string format) {
        if (format != (Mode == "png-mime" ? "image/png" : "PNG")) throw new ArgumentException();
        if (Mode == "png-busy") return null;
        if (Mode == "png-invalid" || Mode == "png-invalid-both") return new byte[64];
        var bytes = (byte[])payload.Clone();
        if (Mode == "png-large") bytes[16] = 127;
        if (Mode == "png-overflow") bytes[33] = 255;
        if (Mode == "png-truncated") Array.Resize(ref bytes, bytes.Length - 1);
        else Array.Resize(ref bytes, bytes.Length + 12);
        return bytes;
    }
    static IntPtr Owner() { return new IntPtr(Mode == "lazy-owner" && reads > 0 ? 2 : 1); }
    static uint Revision() {
        if (Mode == "unstable") return (uint)(517 + reads);
        if (Mode.StartsWith("lazy") && reads > 0) return 518u;
        return Mode == "changed" && File.Exists(Path.Combine(Gate, "go")) ? 518u : 517u;
    }
    static DataObject Snapshot() {
        reads++;
        var data = new DataObject();
        bool large = Mode == "png-chunks-both";
        var bitmap = large ? new Bitmap(397, 397) : new Bitmap(7, 5);
        if (large) {
            var bits = bitmap.LockBits(new Rectangle(0, 0, 397, 397), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            var pixels = new byte[bits.Stride * bits.Height];
            new Random(517).NextBytes(pixels);
            Marshal.Copy(pixels, 0, bits.Scan0, pixels.Length);
            bitmap.UnlockBits(bits);
        }
        bitmap.SetPixel(3, 2, Mode.EndsWith("-replaced") && reads > 1 ? Color.Blue : Color.Red);
        if (Mode.Contains("png")) {
            using (var stream = new MemoryStream()) {
                bitmap.Save(stream, ImageFormat.Png);
                payload = stream.ToArray();
            }
            if (large) File.WriteAllBytes(Path.Combine(Gate, "expected"), payload);
            data.SetData(Mode == "png-mime" ? "image/png" : "PNG", false, new MemoryStream(payload));
            if (Mode.EndsWith("-both")) {
                // Unlike the PNG, the bitmap has no transparency.
                var fallback = new Bitmap(2, 3);
                using (var g = Graphics.FromImage(fallback)) g.Clear(Color.White);
                data.SetImage(fallback);
            }
        } else data.SetImage(bitmap);
        if (Mode == "files" || Mode == "png-files" || Mode == "cut" || Mode.StartsWith("lazy-files") || Mode == "lazy-cut")
            data.SetFileDropList(new System.Collections.Specialized.StringCollection {
                Mode == "lazy-files-replaced" && reads > 1 ? @"C:\different" : @"C:\图 'a'.png" });
        if (Mode == "cut" || Mode == "incomplete" || Mode == "lazy-cut")
            data.SetData("Loopy.Files.Cut", false, new MemoryStream());
        return data;
    }
`;

test("compiled clipboard reader prioritizes files and only publishes approved, unchanged screenshots",
  { skip: !enabled }, async t => {
    const simulated = readFileSync(source, "utf8").replace(/\/\/ Begin clipboard access[\s\S]*?\/\/ End clipboard access/, fixture);
    assert.ok(simulated.includes(fixture));
    // Only the four filesystem imports used by the long-path publisher may
    // remain. Never compile a native clipboard call into this test program.
    const safe = simulated.replace(/\[DllImport\("kernel32\.dll", CharSet = CharSet\.Unicode, ExactSpelling = true(?:, SetLastError = true)?\)\]\s*static extern (?:SafeFileHandle CreateFileW|bool MoveFileW|uint GetFileAttributesW|bool DeleteFileW)\(/g, "");
    assert.doesNotMatch(safe, /\bClipboard\b|DllImport|user32|GetClipboardSequenceNumber|Process\.Start/);

    const root = mkdtempSync(join(tmpdir(), "loopy-clipboard-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const windows = wsl ? execFileSync("wslpath", ["-w", root], { encoding: "utf8" }).trim() : root;
    const framework = wsl ? "/mnt/c/Windows" : process.env.SystemRoot;
    const compiler = ["Framework64", "Framework"].map(name =>
      join(framework, "Microsoft.NET", name, "v4.0.30319", "csc.exe")).find(existsSync);
    assert.ok(compiler, "Missing .NET Framework compiler");
    const options = { cwd: root, timeout: 20000, encoding: "utf8", windowsHide: true };
    writeFileSync(join(root, "mock.cs"), "\ufeff" + simulated);
    execFileSync(compiler, ["/nologo", "/reference:System.Drawing.dll", "/reference:System.Windows.Forms.dll",
      "/reference:System.Web.Extensions.dll", "/out:" + win32.join(windows, "mock.exe"), win32.join(windows, "mock.cs")], options);
    if (wsl) chmodSync(join(root, "mock.exe"), 0o700);

    const folder = "图 'paste' $", dest = join(root, folder);
    mkdirSync(dest);
    async function run(mode, code = 0, relative = folder, powershell = false) {
      const into = join(root, relative), target = win32.join(windows, relative);
      const gate = join(root, mode), ready = join(gate, "ready"), before = readdirSync(into);
      mkdirSync(gate);
      const channel = win32.join(windows, mode);
      const command = powershell ? "powershell.exe" : join(root, "mock.exe");
      const args = powershell ? ["-NoProfile", "-NonInteractive", "-STA", "-Command",
        "$ErrorActionPreference='Stop'; " +
        "Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:LOOPY_MOCK_SOURCE)) " +
        "-ReferencedAssemblies System.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll; " +
        "exit ([LoopyPaste]::Main([string[]]@($env:LOOPY_MOCK_GATE, $env:LOOPY_MOCK_DIR)))"]
        : [channel, target];
      const vars = { LOOPY_MOCK_GATE: channel, LOOPY_MOCK_DIR: target, LOOPY_MOCK_SOURCE: win32.join(windows, "mock.cs") };
      const env = { ...process.env, ...vars, WSLENV: Object.keys(vars).join(":") };
      const result = promisify(execFile)(command, args, { ...options, env })
        .then(output => ({ ...output, code: 0 }), error => error);
      while (!existsSync(ready)) {
        if (await Promise.race([sleep(10), result])) break;
      }
      if (existsSync(ready)) {
        assert.equal(readFileSync(ready, "utf8"), target);
        assert.deepEqual(readdirSync(into), before);
        writeFileSync(join(gate, mode === "deny" ? "stop" : "go"), "");
      }
      const reply = await result;
      assert.equal(reply.code, code, reply.message || reply.stderr);
      assert.equal(existsSync(ready), !["files", "png-files", "cut", "incomplete", "lazy-files", "lazy-files-replaced",
        "lazy-cut", "lazy-replaced", "lazy-owner", "unstable", "lazy-png-replaced"].includes(mode)
        && code !== 18, mode);
      if (code) assert.deepEqual(readdirSync(into), before);
      else return JSON.parse(reply.stdout);
    }
    const paths = ["C:\\图 'a'.png"];
    assert.deepEqual(await run("files"), paths);
    assert.deepEqual(await run("png-files"), paths);
    assert.deepEqual(await run("cut"), { paths, cutToken: "517" });
    await run("incomplete", 1);
    await run("deny", 20);
    await run("changed", 19);
    assert.deepEqual(await run("lazy-files"), paths);
    await run("lazy-files-replaced", 19);
    await run("lazy-cut", 19);
    await run("lazy-replaced", 19);
    await run("lazy-owner", 19);
    await run("unstable", 19);
    assert.deepEqual(await run("first"), { imageName: "image.png" });
    const png = readFileSync(join(dest, "image.png"));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [7, 5]);
    writeFileSync(join(dest, "image-1.png"), "keep");
    mkdirSync(join(dest, "image-2.png"));
    assert.deepEqual(await run("next"), { imageName: "image-3.png" });
    assert.deepEqual(readFileSync(join(dest, "image.png")), png);
    assert.equal(readFileSync(join(dest, "image-1.png"), "utf8"), "keep");
    assert.deepEqual(readdirSync(dest).sort(), ["image-1.png", "image-2.png", "image-3.png", "image.png"]);
    assert.deepEqual(await run("lazy-image"), { imageName: "image-4.png" });
    assert.deepEqual(readFileSync(join(dest, "image-4.png")), png);
    for (const mode of ["png-busy", "png-invalid", "png-large", "png-overflow", "png-truncated"])
      await run(mode, 18);
    await run("lazy-png-replaced", 19);
    for (const [i, mode] of ["png", "png-mime", "lazy-png", "png-both", "lazy-png-both"].entries()) {
      const imageName = "image-" + (5 + i) + ".png";
      assert.deepEqual(await run(mode, 0, folder, mode === "png-mime"), { imageName });
      assert.deepEqual(readFileSync(join(dest, imageName)), png);
    }
    assert.deepEqual(await run("png-invalid-both"), { imageName: "image-10.png" });
    const fallback = readFileSync(join(dest, "image-10.png"));
    assert.deepEqual([fallback.readUInt32BE(16), fallback.readUInt32BE(20)], [2, 3]);
    assert.deepEqual(await run("png-chunks-both"), { imageName: "image-11.png" });
    const large = readFileSync(join(root, "png-chunks-both", "expected"));
    assert.ok(large.length > 512 * 1024 && large.length % (256 * 1024));
    assert.deepEqual(readFileSync(join(dest, "image-11.png")), large);

    // The authorization still receives the ordinary drive or WSL path, even
    // beyond MAX_PATH. Both hosts share the same collision and cleanup rules.
    const deep = join(folder, ...Array(4).fill("目录-" + "a".repeat(70)));
    const deepDest = join(root, deep);
    assert.ok(win32.join(windows, deep).length > 275);
    mkdirSync(deepDest, { recursive: true });
    writeFileSync(join(deepDest, "image.png"), "original");
    mkdirSync(join(deepDest, "image-1.png"));
    assert.deepEqual(await run("deep", 0, deep), { imageName: "image-2.png" });
    assert.deepEqual(await run("deep-ps", 0, deep, true), { imageName: "image-3.png" });
    assert.deepEqual(readdirSync(deepDest).sort(), ["image-1.png", "image-2.png", "image-3.png", "image.png"]);
    assert.equal(readFileSync(join(deepDest, "image.png"), "utf8"), "original");
    for (const n of [2, 3]) assert.deepEqual(readFileSync(join(deepDest, "image-" + n + ".png")), png);
  });
