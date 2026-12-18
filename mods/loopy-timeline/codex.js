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

export async function codexHistory(session, live, inline, startup) {
  const index = session.thread ? null : await readTextFile(home() + "/.codex/session_index.jsonl");
  const thread = codexThread(session, index);
  if (!thread || !live()) return null;
  // One indexed read supplies both the rail and the folded viewport.
  // No command output is fetched until the user opens a tool.
  if (startup && !inline) {
    const items = await codexTranscript(thread, session.cwd);
    if (!live()) return null;
    if (Array.isArray(items) && items.length) {
      return { thread, items, prompts: items.map(({ ordinal, text }) => ({ ordinal, text: text.slice(0, 384) })) };
    }
  }
  const prompts = await query(thread, session.cwd, ...(inline ? ["inline"] : []));
  return Array.isArray(prompts) && prompts.length ? { thread, prompts } : null;
}

// Full-screen history and explicit jumps use the same local projection.
export function codexTranscript(thread, cwd) {
  return query(thread, cwd, "transcript");
}

export async function codexWork(thread, cwd, ordinal, detail) {
  const ids = detail == null ? [ordinal] : [ordinal, detail];
  if (!ids.every(id => Number.isSafeInteger(id) && id >= 0)) return null;
  return query(thread, cwd, "work", ...ids.map(String));
}
