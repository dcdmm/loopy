// Personal Pi extension. Only interactive Herdr terminals start a local pipe.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

// Pi marks BOTH speakers with OSC 133. Only user messages start with a
// background-painted row of padding (SGR 49 resets it, regardless of theme).
// The assistant's unpainted spacer, tool results and draft must stay out.
function prompts(lines, regular) {
  const items = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\x1b\]133;A(?:\x07|\x1b\\)/.test(line)) {
      start = line.includes(" \x1b[49m") ? i : -1;
      continue;
    }
    if (start < 0) continue;
    if (/^\x1b\]133;B(?:\x07|\x1b\\)/.test(line)) { start = -1; continue; }
    const text = stripVTControlCharacters(line).trim().slice(0, 240);
    if (!text) continue;
    items.push({ row: regular ? i : start, text });
    start = -1;
  }
  return items;
}

function transcript(box, view) {
  if (box.scrollView === view) return box.scrollContentLines;
  for (const child of box.children ?? []) {
    const lines = transcript(child, view);
    if (lines) return lines;
  }
}

export function timeline(tui, session, request) {
  if (tui.mode === "regular") {
    const state = tui.captureRenderState?.();
    if (!state) return { error: "unsupported" };
    // Pi 1.6 removes prompt markers before writing the regular screen. Its
    // existing render cache still has them. Older Pi keeps them in the state.
    const lines = tui.childLines?.lines ?? state.previousLines;
    return { mode: tui.mode, top: state.previousViewportTop, items: prompts(lines, true) };
  }
  // Pi 1.x exposes scrollBy and scrollToBottom, but the rendered off-screen
  // lines are on its internal layout. Fail closed if Pi changes that layout.
  const frame = tui.currentLayout;
  const lines = frame?.primaryScrollView && frame.root && transcript(frame.root, frame.primaryScrollView);
  if (!Array.isArray(lines) || !Number.isInteger(tui.viewportTop) ||
      !tui.scrollBy || !tui.scrollToBottom) return { error: "unsupported" };
  const items = prompts(lines, false);
  const version = createHash("sha256").update(session).update(JSON.stringify(items)).digest("hex");
  const moved = request.version === version &&
    (request.row === null || items.some(item => item.row === request.row));
  if (moved) {
    if (request.row === null) tui.scrollToBottom();
    else tui.scrollBy(request.row - tui.viewportTop);
  }
  return { mode: "fullscreen", version, items, moved,
    scroll: { offset: tui.viewportTop, from_bottom: tui.isFollowingOutput ? 0 : 1 } };
}

async function serve(id, tui, conversationId) {
  const dir = join(homedir(), ".pi", "agent", "loopy-timeline");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const session = randomUUID();
  const path = process.platform === "win32" ? "\\\\.\\pipe\\loopy-" + session : join(dir, session);
  const file = join(dir, id + ".json");
  // The random pipe name is independent of Pi's resumable conversation.
  const info = JSON.stringify({ pid: process.pid, session, conversationId });
  const server = createServer(socket => {
    socket.setTimeout(1500, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    let data = "";
    socket.on("data", chunk => {
      data += chunk;
      if (data.length > 256) return socket.destroy();
      if (!data.includes("\n")) return;
      socket.pause();
      try {
        socket.end(JSON.stringify(timeline(tui, session, JSON.parse(data))));
      } catch { socket.destroy(); }
    });
  });
  server.unref();
  const stop = () => {
    server.close();
    try {
      if (readFileSync(file, "utf8") === info) unlinkSync(file);
    } catch { /* Already removed. */ }
  };
  try {
    await new Promise((resolve, reject) => {
      server.on("error", reject);
      server.listen(path, resolve);
    });
    // Only rendezvous metadata goes to disk. Prompt previews stay in memory.
    const temp = file + "." + session;
    writeFileSync(temp, info, { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

export default function (pi) {
  const id = process.env.HC_TERMINAL_ID;
  if (!/^t[0-9a-z]+$/i.test(id)) return;
  let stop;
  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    // The widget factory supplies Pi's live renderer reference. Leave no widget,
    // shortcut, header, or extra blank row in the editor.
    let tui;
    ctx.ui.setWidget("loopy-timeline", ui => {
      tui = ui;
      return { render: () => [], invalidate() {} };
    });
    ctx.ui.setWidget("loopy-timeline", undefined);
    if (!tui) return;
    stop?.();
    let conversationId;
    try {
      const value = ctx.sessionManager?.getSessionId?.();
      if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)) conversationId = value;
    } catch { /* Older Pi versions can still use the timeline. */ }
    stop = await serve(id, tui, conversationId);
  });
  pi.on("session_shutdown", () => { stop?.(); stop = undefined; });
}
