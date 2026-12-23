// A view owns one temporary WSL reader. The first response travels via exec,
// so a slow or disabled localhost forward cannot hold up the first paint.
// Herdr imports are mod-local. Keep git-diff and loopy-timeline in sync.
import { connect } from "net";
import { appHome, exec } from "herdr";

const BOOT = 'worker=$(wslpath -u "$1") || exit 2; shift; exec python3 -I -B -S -X utf8 "$worker" "$@"';
const LIMIT = 8 * 1024 * 1024;

async function receive(socket, limit) {
  let line = "";
  while (line.length <= limit) {
    const bytes = await socket.read(4096);
    if (!bytes?.length) break;
    line += String.fromCharCode(...bytes);
    if (line.endsWith("\n") && line.length <= limit + 1) return line.slice(0, -1);
  }
  throw Error("Incomplete read");
}

async function deadline(cx, ms, fn) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = cx.timer.after(ms, () => reject(Error("Reader timed out")));
  });
  try { return await Promise.race([fn(), timeout]); }
  finally { timer.cancel(); }
}

export class ReadChannel {
  constructor(timeout = 30000) { this.retryAt = 0; this.timeout = timeout; }

  close() {
    const state = this.state;
    this.state = null;
    state?.socket?.close();
  }

  fail(state) {
    if (this.state !== state) return;
    this.close();
    this.retryAt = Date.now() + 60000;
  }

  async open(cx, state, { port, hello, key }) {
    try {
      if (!Number.isInteger(port) || port < 1 || port > 65535 ||
          ![hello, key].every(s => /^[0-9a-f]{64}$/.test(s))) throw Error("Invalid endpoint");
      await deadline(cx, 1800, async () => {
        for (const delay of [0, 50, 150, 350, 250, 350]) {
          if (delay) await cx.sleep(delay);
          if (this.state !== state) return;
          let socket;
          try { socket = await connect("127.0.0.1", port); }
          catch { continue; }
          if (this.state !== state) return socket.close();
          state.socket = socket;
          if (await receive(socket, 64) !== hello) throw Error("Unexpected endpoint");
          await socket.write(key + "\n");
          state.ready = true;
          return;
        }
        throw Error("No local connection");
      });
    } catch { this.fail(state); }
  }

  // Return undefined if busy, disconnected or expired. The caller can do a
  // one-shot read immediately. Requests never queue behind an obsolete view.
  async read(cx, scope, cwd, launch, args) {
    if (this.state && (this.state.scope !== scope || Date.now() - this.state.last > 38000)) this.close();
    const data = JSON.stringify(args);
    if (Date.now() < this.retryAt || data.length > 12000) return;
    let state = this.state;
    if (state && (!state.ready || state.busy)) return;
    try {
      if (!state) {
        state = this.state = { scope, last: Date.now() };
        const file = (appHome() + "/mods/loopy-sessions/read_worker.py").replace(/^\\\\\?\\(?=[a-z]:)/i, "");
        const r = await exec("/bin/sh", ["-c", BOOT, "loopy-reader", file, ...launch, data],
          { cwd, on: null, timeout: this.timeout });
        if (r.code || !r.stdout) throw Error("Reader unavailable");
        const [endpoint, result] = JSON.parse(r.stdout);
        state.last = Date.now();
        if (this.state === state) cx.spawn(task => this.open(task, state, endpoint));
        return result;
      }
      state.busy = true;
      const reply = await deadline(cx, this.timeout, async () => {
        await state.socket.write(data + "\n");
        return receive(state.socket, LIMIT);
      });
      state.last = Date.now();
      return JSON.parse(reply);
    } catch {
      this.fail(state);
    } finally {
      state.busy = false;
    }
  }
}
