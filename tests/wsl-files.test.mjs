import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { functionsFrom } from "./mod-view.mjs";

const source = new URL("../mods/file-explorer/wsl-files.js", import.meta.url);
const distro = "Ubuntu-22.04";
const success = stdout => ({ code: 0, stdout });
const fields = paths => success(paths.join("\0") + "\0");

// No access to the clipboard. Record the calls outside the mod's error handlers.
function host(...results) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return results.shift();
  };
  const paste = async () => {
    calls.push(["paste"]);
    const result = results.shift();
    if (result.code !== 0) throw Error("clipboard unavailable");
    return JSON.parse(result.stdout);
  };
  return { calls, ...functionsFrom(source, { exec, paste }, ["guestPaths", "readClipboard", "writeClipboard"]) };
}

const name = "张’s file 👋 $(echo 'hello') & `x`.txt";
const windows = ["C:\\docs\\" + name, "\\\\wsl.localhost\\Ubuntu-22.04\\home\\me\\folder"];
const linux = ["/other-mount/c/docs/" + name, "/home/me/folder"];

test("WSL paste translates the entire file-drop list as one selection", async () => {
  const h = host(success(JSON.stringify(windows)), fields(linux));
  assert.deepEqual(Array.from((await h.readClipboard(distro)).paths), linux);
  const [read, translate] = h.calls;
  assert.deepEqual(read, ["paste"]);
  assert.deepEqual(translate.slice(0, 2), ["sh", "-c"]);
  assert.deepEqual(translate.slice(3), ["loopy-paths", "-u", ...windows]);
  assert.ok(!translate[2].includes(name));
  const empty = host(success("[]"));
  assert.equal((await empty.readClipboard(distro)).paths.length, 0);
  assert.equal(empty.calls.length, 1);
});

test("WSL keeps the cut revision through a complete file-drop translation only", async () => {
  const h = host(fields(windows), success("517"), success(JSON.stringify({ paths: windows, cutToken: "517" })), fields(linux));
  const cut = await h.writeClipboard(linux, distro, true);
  assert.equal(cut.cutToken, "517");
  const write = h.calls[1][4];
  assert.match(write, /SetFileDropList/);
  assert.match(write, /Loopy\.Files\.Cut/);
  assert.doesNotMatch(write, /local-intent|Preferred DropEffect|hello/);
  assert.deepEqual(h.calls[1].slice(5), windows);
  const pasted = await h.readClipboard(distro);
  assert.equal(pasted.cutToken, cut.cutToken);
  assert.deepEqual(Array.from(pasted.paths), linux);
  const bad = host(success(JSON.stringify({ paths: windows, cutToken: "518" })), fields([linux[0]]));
  const failed = await bad.readClipboard(distro);
  assert.ok(failed.error);
  assert.equal(failed.cutToken, undefined);
});

test("a drop accepts drive letters and both WSL UNC aliases, including extended-length paths", async () => {
  const h = host(fields([...linux, "/home/me"]));
  const drop = ["//?/C:/docs/" + name, "//?/UNC/wsl.localhost/Ubuntu-22.04/home/me/folder/", "//wsl$/ubuntu-22.04/home/me"];
  assert.deepEqual(Array.from((await h.guestPaths(drop, distro)).paths), [...linux, "/home/me"]);
  assert.deepEqual(h.calls[0].slice(5), [...windows, "\\\\wsl$\\ubuntu-22.04\\home\\me"]);
});

test("a single invalid or foreign item rejects the full selection before translation", async () => {
  const h = host();
  for (const path of [
    "//server/share/file", "//wsl$/Debian/etc/passwd", "//wsl.localhost/Ubuntu-22.04-other/x",
    "//?/UNC/server/share/file", "//./C:/demo", "//?/GLOBALROOT/Device/name", "C:relative",
    "C:/", "C:/a/../b", "C:/dir/./x", "C:/dir//x", "C:/a:b", "C:/aux.txt", "C:/folder/COM1",
    "C:/foo.", "C:/foo ", "C:/a\0b", "C:/a\nb", "C:/bad\ud800", "C:/bad\uf000name",
    "//wsl$/Ubuntu-22.04/dir/\uf00afile", "/home/me", "", 3, null,
  ]) assert.ok((await h.guestPaths([windows[0], path], distro)).error, String(path));
  for (const path of ["../foo", "/home/../x", "/", "/home/x\n", "C:/file", null])
    assert.ok((await h.writeClipboard([linux[0], path], distro)).error);
  assert.ok((await h.writeClipboard([], distro)).error);
  assert.equal(h.calls.length, 0);
});

test("WSL copy pipes filenames separately from command text, including large selections", async () => {
  const files = Array.from({ length: 300 }, (_, i) => windows[0] + i + "z".repeat(80));
  const paths = files.map((_, i) => linux[0] + i + "z".repeat(80));
  const h = host(fields(files), success("true"));
  assert.equal((await h.writeClipboard(paths, distro)).error, undefined);
  const [translate, write] = h.calls;
  assert.deepEqual(translate.slice(3), ["loopy-paths", "-w", ...paths]);
  assert.deepEqual(write.slice(0, 2), ["sh", "-c"]);
  assert.match(write[4], /SetFileDropList/);
  assert.match(write[4], /OpenStandardInput/);
  assert.ok(!write.slice(0, 5).join("").includes(name));
  assert.deepEqual(write.slice(5), files);
  if (process.platform === "win32") return;
  // Check the real shell framing. Replace the Windows command with cat.
  const pipe = write[2].split("|")[0];
  assert.ok(!pipe.includes("powershell"));
  const result = spawnSync("sh", ["-c", pipe, ...write.slice(3)], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, files.length + "\0" + files.join("\0") + "\0");
});

test("missing files, ambiguous paths and incomplete replies cannot trigger a partial copy", async () => {
  for (const reply of [
    { code: 18, stdout: windows[0] + "\0" }, { code: 3, stdout: "" },
    fields([windows[0]]), fields([windows[0], "\\\\server\\other\\item"]), success(windows.join("\0")),
  ]) {
    const h = host(reply);
    assert.ok((await h.writeClipboard(linux, distro)).error);
    assert.equal(h.calls.length, 1);
  }
  assert.ok((await host(fields(["relative/path", linux[1]])).guestPaths(windows, distro)).error);
  assert.ok((await host(fields(windows), success("")).writeClipboard(linux, distro)).error);
  for (const reply of [success("bad JSON"), success('"C:/text"'), { code: 1, stdout: "[]" }])
    assert.ok((await host(reply).readClipboard(distro)).error);
});

test("WSL translates existing paths and rejects wslpath's symlink substitutions", {
  skip: process.platform !== "linux" || !process.env.WSL_DISTRO_NAME,
}, async () => {
  const distro = process.env.WSL_DISTRO_NAME;
  const exec = async (cmd, args) => {
    if (cmd !== "sh" || args[2] !== "loopy-paths") throw Error("unexpected command");
    const p = spawnSync(cmd, args, { encoding: "utf8" });
    return { code: p.status, stdout: p.stdout };
  };
  const { translate } = functionsFrom(source, { exec }, ["translate"]);
  const files = ["/etc/passwd", "/usr/bin"];
  const hostPaths = await translate(files, distro, true);
  assert.deepEqual(Array.from(await translate(hostPaths, distro, false)), files);
  await assert.rejects(translate(["/proc/self/exe"], distro, true));
});

test("a mixed host drop accepts normalized Linux files without weakening clipboard validation", async () => {
  const drop = host(fields(linux));
  assert.deepEqual(Array.from((await drop.guestPaths([windows[0], linux[1]], distro, true)).paths), linux);
  assert.deepEqual(drop.calls[0].slice(5), [windows[0], linux[1]]);
  for (const path of ["/a/../b", "//server/share", "/root//x", "/"]) {
    assert.ok((await drop.guestPaths([path], distro, true)).error);
  }
  assert.equal(drop.calls.length, 1);
  const clipboard = host(success(JSON.stringify(linux)));
  assert.ok((await clipboard.readClipboard(distro)).error);
  assert.equal(clipboard.calls.length, 1);
});
