import { settings, window as app } from "herdr";

// The editor publishes successful writes, including the final flush on close.
// A cursor per view lets a hidden panel catch up independently of an open diff.
const SAVES = Symbol.for("loopy.fileSaves.v1");
const SAVE_LISTENERS = Symbol.for("loopy.fileSaveListeners.v1");
const windowsPath = path => path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//")
  .replace(/^\/\/\?\//, "").toLowerCase();

function foreground() {
  const win = app();
  return win?.active !== false && win?.visible !== false;
}

export class WorkingTreeChanges {
  // Only retain init's AsyncContext. A timer runs in the subscribing view
  // even when the editor that woke it is closing or belongs to another tab.
  listen(cx, refresh) {
    this.wake = () => {
      if (!this.queued && !this.timer) this.queued = cx.timer.after(0, cx => {
        this.queued = null;
        if (this.wake) refresh(cx);
      });
    };
    (globalThis[SAVE_LISTENERS] ??= new Set()).add(this.wake);
  }

  close() {
    globalThis[SAVE_LISTENERS]?.delete(this.wake);
    this.wake = null;
    this.queued?.cancel();
    this.begin();
  }

  // A read covers everything known when it starts. Saves arriving during
  // that read must still cause another one, even within the same millisecond.
  begin() {
    this.timer?.cancel();
    this.timer = null;
    this.dirty = false;
    this.cursor = globalThis[SAVES]?.at(-1);
  }

  pending({ root, on }, wake) {
    if (!root) return false;
    if (wake) this.dirty = true;
    if (this.dirty) return true;
    const saves = globalThis[SAVES];
    if (!saves?.length || this.cursor === saves.at(-1)) return false;
    const start = this.cursor ? saves.indexOf(this.cursor) + 1 : 0;
    // A long absence may have overflowed the editor's bounded queue.
    const missed = this.cursor ? !start : saves.length === 64;
    this.cursor = saves.at(-1);
    const normalize = !on && app()?.platform === "windows" && !settings()?.wsl ? windowsPath : path => path;
    const prefix = normalize(root).replace(/\/+$/, "") + "/";
    this.dirty = missed || saves.slice(start).some(save =>
      (save.on ?? null) === (on ?? null) && normalize(save.path).startsWith(prefix));
    return this.dirty;
  }

  // Called on save, redraw and the existing slow tick. A single short delay
  // folds saves, index updates and the native replace notification together.
  schedule(cx, ready, read) {
    if (this.timer || !foreground() || !ready()) return;
    const timer = this.timer = cx.timer.after(160, cx => {
      if (this.timer !== timer) return;
      this.timer = null;
      if (foreground() && ready()) read(cx);
    });
  }
}
