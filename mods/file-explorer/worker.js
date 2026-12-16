// A view owns one reader for its current local project. Herdr has no stdin
// stream for exec. Exchange small, numbered messages in this mod's data
// directory, which both Windows and WSL can reach without starting a shell.
import { appHome, exec } from "herdr";
import * as fs from "fs/promises";

function guestPath(path, wsl) {
  if (!wsl) return path;
  const drive = /^([a-z]):\/(.*)$/i.exec(path.replace(/\\/g, "/"));
  return drive ? "/mnt/" + drive[1].toLowerCase() + "/" + drive[2] : null;
}

// Watching the requests themselves would cause an endless rescan.
function watchesChannel(root, dir) {
  const normalized = path => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() + "/";
  return normalized(dir).startsWith(normalized(root));
}

export class FolderWorker {
  session = null;
  retryAt = 0;

  stop() {
    const s = this.session;
    this.session = null;
    if (s?.started) fs.writeFile(s.dir + "/stop", "").catch(() => {});
  }

  start(s, command, args, cx) {
    s.started = true;
    cx.spawn(async () => {
      try {
        await exec(command, [...args, "--serve", s.root, s.guest], { timeout: 600000 });
      } catch {
        // Missing Python, host timeout or machine shutdown. Pending callers
        // will fall back to the normal scanner.
      } finally {
        if (s === this.session) {
          this.session = null;
          if (!s.used) this.retryAt = Date.now() + 60000;
        }
        // Normally the worker cleans up. A failed launch never ran that code.
        for (const file of await fs.readdir(s.dir).catch(() => [])) {
          if (/^(stop|\d+\.(req|json(\.tmp)?))$/.test(file)) await fs.unlink(s.dir + "/" + file).catch(() => {});
        }
        await fs.rmdir(s.dir).catch(() => {});
      }
    });
  }

  async read(command, args, root, paths, cx) {
    if (Date.now() < this.retryAt) return null;
    if (this.session && this.session.root !== root) this.stop();
    let s = this.session;
    try {
      if (!s) {
        const dir = appHome() + "/data/file-explorer/scan-" + Date.now() + "-" + Math.random().toString(36).slice(2);
        const guest = guestPath(dir, command === "python3");
        if (!guest || watchesChannel(root, guest)) return null;
        s = this.session = { dir, guest, root, id: 0, ready: fs.mkdir(dir) };
      }
      await s.ready;
      if (s !== this.session) {
        if (!s.started) await fs.rmdir(s.dir).catch(() => {});
        return null;
      }
      if (!s.started) this.start(s, command, args, cx);
      const prefix = s.dir + "/" + ++s.id;
      // The trailing newline commits a complete request. Replies are renamed
      // into place atomically. Concurrent clicks cannot consume each other's data.
      await fs.writeFile(prefix + ".req", JSON.stringify(paths) + "\n");
      const reply = prefix + ".json";
      const deadline = Date.now() + (s.used ? 900 : 2500);
      while (s === this.session && Date.now() < deadline) {
        if (await fs.exists(reply)) {
          const text = await fs.readFile(reply, "utf8");
          fs.unlink(reply).catch(() => {});
          s.used = true;
          return JSON.parse(text);
        }
        await cx.sleep(s.used ? 4 : 12);
      }
    } catch {
      // A nonstandard WSL mount or unavailable data directory is recoverable.
    }
    if (s && this.session === s) {
      this.retryAt = Date.now() + 60000;
      this.stop();
    }
    return null;
  }
}
