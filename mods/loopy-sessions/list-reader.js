// A single local connection belongs to this panel and machine. The Python
// reader sends ASCII JSON lines so a split UTF-8 sequence never needs buffering.
import { connect } from "net";

async function receive(socket, limit) {
  let line = "";
  while (line.length <= limit) {
    const bytes = await socket.read(4096);
    if (!bytes?.length) break;
    line += String.fromCharCode(...bytes);
    if (line.endsWith("\n")) return line.slice(0, -1);
  }
  throw Error("Incomplete session reply.");
}

async function deadline(cx, ms, operation) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = cx.timer.after(ms, () => reject(Error("Session reader timed out.")));
  });
  try { return await Promise.race([operation(), timeout]); }
  finally { timer.cancel(); }
}

export class ListReader {
  constructor(cx, read) {
    this.cx = cx;
    this.read = read;
    this.retryAt = 0;
  }

  fail(state) {
    if (this.current !== state) return;
    state.failed = true;
    this.retryAt = Date.now() + 60000;
    this.close();
  }

  close() {
    const previous = this.current;
    this.current = null;
    previous?.socket?.close();
  }

  async open(state, { port, hello, key }) {
    try {
      await deadline(this.cx, 1200, async () => {
        const socket = await connect("127.0.0.1", port);
        if (this.current !== state) return socket.close();
        state.socket = socket;
        if (await receive(socket, 64) !== hello) throw Error("Unexpected reader.");
        await socket.write(key + "\n");
      });
    } catch {
      this.fail(state);
    }
  }

  async list(where, request) {
    const host = JSON.stringify([where.wsl, where.windows]);
    if (this.host !== host) {
      this.close();
      this.host = host;
      this.retryAt = 0;
    }
    if (this.current && Date.now() - this.current.last > 38000) this.close();
    const state = this.current;
    // Concurrent loads must never consume each other's replies. Only list
    // reads can be replayed, and the existing one-shot path remains available.
    if (request.op !== "list" || state?.busy || Date.now() < this.retryAt) return this.read(where, request);
    const data = JSON.stringify(request);
    if (data.length + (state ? 0 : ',"reuse":true'.length) > 24000) return this.read(where, request);
    if (!state) {
      const next = this.current = { busy: true, last: Date.now() };
      try {
        const reply = await this.read(where, { ...request, reuse: true });
        if (this.current === next) {
          if (reply.worker) next.ready = this.open(next, reply.worker);
          else this.fail(next);
        }
        delete reply.worker;
        return reply;
      } catch (error) {
        if (this.current === next) this.close();
        throw error;
      } finally {
        next.busy = false;
      }
    }
    state.busy = true;
    let reply;
    try {
      await state.ready;
      if (this.current !== state) throw Error("Session reader closed.");
      reply = await deadline(this.cx, 20000, async () => {
        await state.socket.write(data + "\n");
        return JSON.parse(await receive(state.socket, 8 * 1024 * 1024));
      });
      state.last = Date.now();
    } catch (error) {
      this.fail(state);
      if (!state.failed || this.host !== host) throw error;
      return this.read(where, request);
    } finally {
      state.busy = false;
    }
    if (reply.error) throw Error(reply.error);
    return reply;
  }
}
