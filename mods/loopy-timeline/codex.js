import { appHome, exec, home, readTextFile, settings, window as app } from "herdr";
import { codexThread } from "./turns.js";

let reader;
async function query(thread, cwd, ...mode) {
  reader ??= await readTextFile(appHome() + "/mods/loopy-timeline/codex.py");
  if (!reader) return null;
  const windows = !settings()?.wsl && app()?.platform === "windows";
  const args = ["-I", "-B", "-S", "-c", reader, thread, cwd, ...mode];
  // Pass identifiers, never displayed text or commands, to the local reader.
  for (const [command, ...pre] of windows ? [["py", "-3"], ["python"]] : [["python3"]]) {
    try {
      const r = await exec(command, [...pre, ...args], { timeout: 4000 });
      if (!r.code) return JSON.parse(r.stdout);
    } catch { /* Try the next available local Python launcher. */ }
  }
  return null;
}

export async function codexHistory(session, live, inline, rows) {
  const index = session.thread ? null : await readTextFile(home() + "/.codex/session_index.jsonl");
  const thread = codexThread(session, index);
  if (!thread || !live()) return null;
  // Wrap just the last few screens. The same trip to the local core can
  // also bring back a bounded suffix of older replies, without tool output.
  if (rows && !inline) {
    const limit = Math.max(6, Math.ceil((rows - 5) * 3 / 8));
    const mode = session.shellPid && settings()?.wsl
      ? ["resume", String(limit), String(session.shellPid)] : ["snapshot", String(limit)];
    const page = await query(thread, session.cwd, ...mode);
    if (!live()) return null;
    if (page?.items?.length && page.prompts?.length) return { thread, ...page };
    if (!page) {
      // Fall back if the host truncated the payload or the reader is older.
      const small = await query(thread, session.cwd, "window", String(limit));
      if (live() && small?.items?.length && small.prompts?.length) return { thread, ...small };
    }
    if (!live() || page?.prompts?.length === 0) return null;
  }
  const prompts = await query(thread, session.cwd, ...(inline ? ["inline"] : []));
  return Array.isArray(prompts) && prompts.length ? { thread, prompts } : null;
}

export function codexRange(thread, cwd, first, last) {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first) return null;
  return query(thread, cwd, "range", String(first), String(last));
}

// Full-screen history and explicit jumps use the same local projection.
export function codexTranscript(thread, cwd) {
  return query(thread, cwd, "transcript");
}

export async function codexWork(thread, cwd, ordinal, detail, channel, cx) {
  const ids = detail == null ? [ordinal] : [ordinal, detail];
  if (!ids.every(id => Number.isSafeInteger(id) && id >= 0)) return null;
  const wsl = settings()?.wsl, args = ids.map(String);
  if (wsl && channel) {
    const scope = JSON.stringify([wsl, thread, cwd]);
    const result = await channel.read(cx, scope, undefined, ["timeline", thread, cwd], args);
    if (result !== undefined) return result;
  }
  return query(thread, cwd, wsl && detail == null ? "work-page" : "work", ...args);
}
