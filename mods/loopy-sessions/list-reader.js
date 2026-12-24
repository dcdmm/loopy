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
    previous?.retry?.cancel();
    previous?.socket?.close();
  }

  cancel(id) {
    const state = this.current, search = state?.search;
    if (!search || search.id !== id) return false;
    search.cancelled = true;
    // One outstanding request per socket. An empty line following its
    // complete frame asks the worker to stop, without losing its cache.
    if (search.write) search.stop ??= search.write.then(() => state.socket.write("\n"))
      .catch(() => { if (this.current === state) this.close(); });
    return true;
  }

  async open(state, endpoint, delays) {
    const { port, hello, key } = endpoint;
    try {
      await deadline(this.cx, 1200, async () => {
        let socket;
        try { socket = await connect("127.0.0.1", port); }
        catch (error) {
          // Windows can take a moment to forward a newly bound WSL port.
          // Retry only the connection, never a failed handshake or request.
          if (this.current !== state || !delays.length) throw error;
          state.retry = this.cx.timer.after(delays.shift(), () => {
            if (this.current !== state) return;
            state.retry = null;
            state.ready = this.open(state, endpoint, delays);
          });
          return;
        }
        if (this.current !== state) return socket.close();
        state.socket = socket;
        if (await receive(socket, 64) !== hello) throw Error("Unexpected reader.");
        await socket.write(key + "\n");
      });
    } catch {
      this.fail(state);
    }
  }

  // A connection can still be opening when the first page is painted.
  // Background summaries may use it later, but must never launch Python.
  canPrefetch() {
    return !!this.current?.ready && Date.now() - this.current.last <= 38000;
  }

  async request(where, request, { idleOnly = false } = {}) {
    const host = JSON.stringify([where.wsl, where.windows]);
    if (this.host !== host) {
      this.close();
      this.host = host;
      this.retryAt = 0;
    }
    if (this.current && Date.now() - this.current.last > 38000) this.close();
    const state = this.current;
    if (idleOnly && (!state?.socket || request.op !== "latest")) return null;
    const fallback = () => idleOnly ? null : this.read(where, request);
    // Only a list starts a worker. Detail reads may use an idle connection
    // but must never wait behind a scan or consume its reply.
    const allowed = request.op === "list" || (state && ["latest", "preview", "reference"].includes(request.op));
    if (!allowed || state?.busy || Date.now() < this.retryAt) return fallback();
    const data = JSON.stringify(request);
    if (data.length + (state ? 0 : ',"reuse":true'.length) > 24000) return fallback();
    if (!state) {
      const next = this.current = { busy: true, last: Date.now() };
      try {
        const reply = await this.read(where, { ...request, reuse: true });
        if (this.current === next) {
          if (reply.worker) next.ready = this.open(next, reply.worker, where.wsl ? [50, 150, 350, 250, 350] : []);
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
    const search = state.search = request.cancel ? { id: request.cancel } : null;
    let reply;
    try {
      await state.ready;
      if (search?.cancelled) return { rows: [], cancelled: true };
      if (this.current !== state) throw Error("Session reader closed.");
      if (state.retry) return fallback();
      reply = await deadline(this.cx, 20000, async () => {
        const write = state.socket.write(data + "\n");
        if (search) search.write = write;
        await write;
        const response = await receive(state.socket, 8 * 1024 * 1024);
        if (search?.stop) await search.stop;
        return JSON.parse(response);
      });
      state.last = Date.now();
    } catch (error) {
      this.fail(state);
      if (search?.cancelled) return { rows: [], cancelled: true };
      if (!state.failed || this.host !== host) throw error;
      return fallback();
    } finally {
      state.search = null;
      state.busy = false;
    }
    if (reply.error) throw Error(reply.error);
    return reply;
  }
}
