import { appHome, exec, home, readTextFile, settings, window as app } from "herdr";
import { codexThread } from "./turns.js";

let reader;
async function query(thread, cwd, transcript = false) {
  reader ??= await readTextFile(appHome() + "/mods/loopy-timeline/codex.py");
  if (!reader) return null;
  const windows = !settings()?.wsl && app()?.platform === "windows";
  const args = ["-I", "-B", "-S", "-c", reader, thread, cwd];
  if (transcript) args.push("transcript");
  // Only the thread ID, project path and read mode leave the view.
  for (const [command, ...pre] of windows ? [["py", "-3"], ["python"]] : [["python3"]]) {
    try {
      const r = await exec(command, [...pre, ...args], { timeout: 4000 });
      if (!r.code) return JSON.parse(r.stdout);
    } catch { /* Try the next available local Python launcher. */ }
  }
  return null;
}

export async function codexHistory(session, live) {
  const index = session.thread ? null : await readTextFile(home() + "/.codex/session_index.jsonl");
  const thread = codexThread(session, index);
  if (!thread || !live()) return null;
  const prompts = await query(thread, session.cwd);
  return Array.isArray(prompts) && prompts.length ? { thread, prompts } : null;
}

// Fetch replies only on a click, including when Codex owns the whole screen.
export function codexTranscript(thread, cwd) {
  return query(thread, cwd, true);
}
