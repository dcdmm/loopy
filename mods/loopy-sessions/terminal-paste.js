import { focused, notify, panes, run, terminals, window } from "herdr";
import { agentKey } from "./reader.js";

// Only shadow the stock Windows binding inside Loopy. Leave explicit unbinds,
// custom shortcuts and chord prefixes alone, including the Windows Ctrl alias.
export function bindTerminalPaste(cx, bindings) {
  if (window()?.platform !== "windows") return false;
  const matches = bindings.filter(b => ["terminal", "layout:loopy", "global"].includes(b.section) &&
    /^(?:ctrl|secondary)-v(?:\s|$)/i.test(b.keys?.trim()));
  const [key] = matches;
  if (matches.length !== 1 || key.section !== "terminal" || key.keys !== "ctrl-v" ||
      key.action !== "terminal.paste_image") return false;
  cx.bind_keys([{ keystroke: "ctrl-v", context: "layout == loopy > Terminal", action: "loopy-sessions.paste" }]);
  return true;
}

function usesAltV(address) {
  const t = terminals().find(t => t.address === address);
  if (t?.state !== "live") return false;
  const foreground = t.foreground?.name;
  let agent = agentKey(foreground);
  if (!agent) {
    // A report can outlive the CLI. Trust it for a runtime or Windows
    // launcher, but never override a shell or editor now in the foreground.
    if (foreground && !/^(?:nodejs|node|bun|pwsh|powershell|cmd)(?:\.exe)?$/i.test(foreground)) return false;
    const pane = panes().find(p => p.terminal === address);
    agent = agentKey(t.report?.app, pane?.app, t.program?.key, pane?.program?.key);
  }
  return agent === "pi" || agent === "claude" || agent === "agy";
}

export function pasteTerminal(cx) {
  try {
    const focus = focused();
    const address = focus?.shown || focus?.terminal || focus?.agent;
    if (!address) return;
    // No text does not prove there's an image. Let the CLI inspect the
    // clipboard itself. Herdr encodes the key in the terminal's current mode.
    if (/^t[0-9a-z]+$/i.test(address) && !cx.read_from_clipboard() && usesAltV(address)) {
      return run("terminal.send_key", { terminal: address, keys: "alt-v" });
    }
    // Native Ctrl+V already handles text, Codex and cross-machine transfer.
    run("terminal.paste_image");
  } catch {
    // Never replay a potentially delivered key or end the command listener.
    notify({ title: "Could not paste into the terminal", timeout: 2500 });
  }
}
