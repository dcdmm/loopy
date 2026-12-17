// Shared by Projects and the tab/pane headers. Herdr isolates mod imports,
// so loopy-projects and git-diff each carry this small adapter.
import { openOverlay, settings, shared } from "herdr";

export function terminalColors(t) {
  const { wsl, dark } = settings();
  // Remote addresses already include their machine. Local addresses like
  // t1 can exist independently on Windows and in each WSL distro.
  const key = JSON.stringify(["loopy.terminal.colors", wsl || null]);
  const saved = shared(key) ?? {};
  const ink = token => {
    if (!/^ansi[1-6]$/.test(token)) return null;
    return (dark && t["ansi" + (8 + Number(token[4]))]) || t[token];
  };
  return { key, saved, ink, color: address => address ? ink(saved[address]) : null };
}

export function openTerminalColors(terminal, pane, expanded = false) {
  if (terminal) openOverlay({ mod: "loopy-projects", kind: "popup", width: 230, height: 108,
    props: { tab: "session", target: { terminal, pane }, expanded } });
}
