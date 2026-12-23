// One serialized PDFium session for local editor panes. Herdr exec has no
// streaming stdin. Files in a private, per-launch directory carry metadata only.
import { appHome, exec, settings } from "herdr";
import { exists, mkdir, readFile, readdir, rmdir, unlink, writeFile } from "fs/promises";
import { hostPath } from "./windows-image.js";

const pool = globalThis[Symbol.for("loopy.pdf.worker.v1")] ??= { tail: Promise.resolve() };

async function cleanup(dir) {
  for (const name of await readdir(dir).catch(() => [])) {
    if (/^(stop|\d+\.(req|tmp|json))$/.test(name)) await unlink(dir + "/" + name).catch(() => {});
  }
  await rmdir(dir).catch(() => {});
}

export function stopPdfWorker() {
  const s = pool.live;
  if (!s) return;
  pool.live = null;
  writeFile(s.dir + "/stop", "").catch(() => {});
}

function current(key) {
  const s = pool.live;
  // Retire before the helper's 30 s idle deadline and Core's 10 min limit.
  if (s && (s.key !== key || Date.now() - s.used >= 29000 || Date.now() - s.born >= 560000))
    stopPdfWorker();
  return pool.live;
}

function start(cx, s, launch) {
  cx.spawn(async () => {
    try {
      const dir = hostPath(s.dir);
      s.exit = await (launch ? launch(dir) : exec(s.tool, ["--serve", dir], { timeout: 600000 }));
    } catch {
      s.exit = { code: -1, stdout: "" };
    } finally {
      if (pool.live === s) pool.live = null;
      await cleanup(s.dir);
    }
  });
  s.started = true;
}

async function exchange(cx, key, args, tool, launch) {
  let s = current(key);
  if (!s) {
    const dir = appHome() + "/data/file-editor-preview/worker." + Date.now() + "-" + Math.random().toString(36).slice(2);
    await mkdir(dir);
    s = pool.live = { key, dir, tool, id: 0, born: Date.now(), used: Date.now() };
  }
  const prefix = s.dir + "/" + ++s.id;
  const deadline = Date.now() + 25000;
  try {
    // The newline commits the request. The helper publishes a complete reply by rename.
    await writeFile(prefix + ".req", JSON.stringify(args) + "\n");
    if (s.id === 1) start(cx, s, launch);
    while (pool.live === s && Date.now() < deadline) {
      if (await exists(prefix + ".json")) {
        const reply = JSON.parse(await readFile(prefix + ".json", "utf8"));
        if (!Number.isInteger(reply.code) || typeof reply.stdout !== "string") throw Error("Invalid PDF response");
        if (launch && reply.tool?.startsWith("/")) {
          s.tool = reply.tool;
          s.guest = reply.guest === true;
        }
        if (!s.tool) throw Error("PDF renderer verification failed");
        s.used = Date.now();
        return reply;
      }
      await cx.sleep(s.id === 1 ? 12 : 6);
    }
    // An initial WSL copy or hash check can fail before the helper starts.
    if (s.exit?.code) return s.exit;
    throw Error("PDF renderer stopped or timed out. Try refreshing the preview.");
  } catch (error) {
    if (pool.live === s) stopPdfWorker();
    // Once launched, let the exit callback remove the stop signal too.
    if (!s.started) await cleanup(s.dir);
    throw error;
  } finally {
    for (const ext of [".req", ".json"]) unlink(prefix + ext).catch(() => {});
  }
}

// Enqueue the whole operation, including the decision to start a renderer.
// Two tabs opening together must not both bootstrap from the same idle state.
export function withPdfWorker(cx, operation) {
  const key = JSON.stringify([appHome(), settings()?.wsl || ""]);
  const task = pool.tail.then(() => {
    const live = current(key);
    return operation(live?.tool, (args, tool, launch) => exchange(cx, key, args, tool, launch), live?.guest);
  });
  pool.tail = task.catch(() => {});
  return task;
}
