// The diff pane: what the Git panel's selection changed, file by file, beside the terminals.
// One a tab (props { tab }). What it shows is asked for through shared `git-diff.open`:
//   { tab, root, on, source, path, group, at }
// `source` is { kind: "work" } (what is not committed), { kind: "commit", sha, parent, title,
// sub }, { kind: "compare", from, to, title, sub } (two commit IDs, the older one first),
// { kind: "branch", branch, base } (two full refs), { kind: "stash", sha, title, sub } or
// { kind: "history", path, at } (one file's commits: `at` is the one to show first). `path` is the file to show first, and `group`
// which list it is in when there are two: "staged" or "unstaged", "untracked" in a stash.
//
//   take()      a request: reads the lists of files (lists(), read()) and shows one (open())
//   open()      reads one file's diff and makes its rows (diff.js)
//   table()     draws them, side by side or one under the other
//   mark()      a file as viewed; a mark goes when the file changes again
//   readHistory()  one file's commits (history.js), in the place of the list of files:
//               showStep() shows what one of them changed, more() reads further back,
//               peek() looks for a new commit, and `before` is the way back
//
// Only the explicit hunk actions in a working-tree diff change the Git index.
//
// Keys, while the pane has the keyboard: J/K or ↓/↑ the next and the previous file, V viewed
// (and on to the next one not viewed), S side by side or not, W the whole file, O the editor,
// H the file's history and B back from it. In a history J/K are the older and the newer commit.
// The mouse's back and forward buttons, over the pane: the previous and the next file.
//
// A task begun in render() (title(), requests(), filePicked(), wrapPlan(), and the pickers' and
// the notes' in their files) first waits `cx.sleep(0)`, never `await null`: out of the draw,
// where cx.notify() and commands are refused, and still this view. A plain await's continuation
// waits in the job queue every mod shares and can run under another mod, which would then own
// what it makes (key bindings, a localStorage write) and release it when it reloads.

// Loopy adaptation of Herdr Power Tools: use Better Icons in the file list and diff header.
import { View, div, svg, image, PathBuilder } from "gpui-kit";
import { fileIcon, followFileIcons, isLight } from "./file-icons.js";
import { v_flex, h_flex, Popover, Scrollbar, ScrollHandle, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, props, openOverlay, run, layout, shared, setShared, nextCommand, checking, appHome, window as app } from "herdr";
import { mkdir, unlink, writeFile } from "fs/promises";
import * as diff from "./diff.js";
import * as commitDiff from "./commit-diff.js";
import * as workDiff from "./work-diff.js";
import { ReadChannel } from "./read-channel.js";
import * as images from "./images.js";
import * as history from "./history.js";
import * as review from "./review.js";
import * as syntax from "./syntax.js";
import * as wrap from "./wrap.js";
import { guard } from "./git-guard.js";
import FilePicker, { FILE_PICK } from "./file-picker.js";
import ReviewNotes from "./notes.js";
import GraphView from "./graph-view.js";
import { fileLabel, lineCounts } from "./file-row.js";
import GitPanel from "./source-control.js";
import Tabs from "./tabs.js";
import PaneHeader from "./pane-header.js";
import GitDialog from "./git-dialog.js";
import MergeEditor from "./merge-editor.js";
import Blame from "./blame.js";
import { hasSidebarList, navigate, SIDEBAR_LIST } from "./navigation.js";
import { needsGit, sh } from "./sh.js";
import { WorkingTreeChanges } from "./working-tree.js";

const MOD = "git-diff";
// The pane's name: a mod pane's own title is its folder's name.
const TITLE = "Git Review";
const OPEN = `${MOD}.open`;
const EDITOR = "file-editor";
const ICON = (name) => `mods/${MOD}/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;
const { READ, DIFF, PATCH, CONTEXT } = review;
const patchArgs = (range, context, path) => [...PATCH, `-U${context}`, ...range, "--", path];
// The commit that renamed a file, read with both of its names: one diff, of what changed in it.
const renamedArgs = (range, context, from, path) => [...PATCH.filter((a) => a !== "--no-renames"), "-M", `-U${context}`, ...range, "--", from, path];
// These scripts take data as arguments on the checkout's machine.
const APPLY = 'patch=$1; shift; printf "%s" "$patch" | git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" -';
// On Windows a whole command line is at most 32,767 characters, which a big hunk outgrows: there
// the hunk goes in a file of the app's, which git reads.
const APPLY_FILE = 'f=$1; shift; git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" - < "$f"';
const READ_CONTEXT = `git cat-file blob "$1" | LC_ALL=C awk -v first="$2" -v last="$3" 'NR >= first {print substr($0, 1, 8004)} NR == last {exit}'`;
const INDEX_CHANGED = "loopy-git.index-changed";
const staging = new Set();
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;
// The text: its size, a character's width at that size, a row's height, a line number's room.
// The size is the terminals' (as Herdr's own Changes diff has it since 0.1.17), else BASE; the
// rest grow with it from what they were at 12 px. fit() sets them, as each draw begins.
const BASE = 12, SIGN = 16;
let SIZE = BASE, CHAR = 7.23, ROW = 20, NUMBER = 44;
function fit() {
  const s = settings();
  SIZE = Number(s?.font_size) || BASE;
  // Lark Plus uses 500 font units per terminal column in an 833-unit em.
  const family = s?.font_family;
  CHAR = SIZE * (family === "Loopy Lark Plus SC" ? 500 / 833 : family === "Inconsolata" ? 0.5 : 7.23 / 12);
  ROW = Math.round(SIZE * (20 / 12));
  NUMBER = Math.round(SIZE * (44 / 12));
}
// File list width and row height, the minimum pane width for it, and the toolbar height.
const LIST = 250, FILE_ROW = 25, NARROW = 860, TOOLBAR = 36;
// A row of a file's history: the subject, and under it who and when.
const STEP = 42;
// Leave enough columns to read short statements on both sides at the configured font size.
const WIDE = 540, MIN_COLUMNS = 32, RULER = 10, DIVIDER = 3;
// Lines around a change, and "all of them" for the whole file.
const WHOLE = 100000;
const GAP_LINES = 80, EXPANDED_LINES = 640;
// How much comparing of words one file gets (the lengths of two lines, multiplied, summed).
const WORDS = 6000000;
const COLOR_CHARS = 18000;
// Periodic fallback for a missing watch, WSL (which can silently miss
// events), and another machine whose folder can't be watched.
const TICK = 2000, HERE_EVERY = 15000, THERE_EVERY = 8000;
const VIEWED_MOST = 800;

const base = (path) => path.slice(path.lastIndexOf("/") + 1);
const parent = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
// Resolve once per draw so changing themes recolors cached diff rows too.
function reviewColors(t) {
  return {
    ...t,
    background: t.editor_background ?? t.background,
    added: t.git_added ?? t.ansi2, deleted: t.git_deleted ?? t.ansi1, modified: t.git_modified ?? t.blocked,
    insertLine: t.diff_insert ? t.diff_insert + "40" : t.ansi2 + "24",
    removeLine: t.diff_remove ? t.diff_remove + "38" : t.ansi1 + "24",
    insertWord: t.diff_insert ? t.diff_insert + "80" : t.ansi2 + "55",
    removeWord: t.diff_remove ? t.diff_remove + "70" : t.ansi1 + "55",
    syntax: {
      keyword: t.syntax_keyword ?? t.ansi5, string: t.syntax_string ?? t.ansi2,
      comment: t.syntax_comment ?? t.muted, number: t.syntax_number ?? t.ansi6,
      constant: t.syntax_number ?? t.ansi5, docstring: t.syntax_docstring ?? t.ansi2,
      type: t.syntax_type ?? t.foreground, function: t.syntax_function ?? t.foreground,
    },
  };
}
const markColor = (t, mark) => (mark === "A" || mark === "U" ? t.added : mark === "D" || mark === "!" ? t.deleted : t.modified);
const lineKey = (line) => line.pair == null ? line.text : `${line.text}\0${line.pair}`;
// A space the text element can't drop at the start or the end of a piece of a line.
const hard = (text) => text.replace(/ /g, " ");
const sourceKey = review.sourceKey;

export default class GitDiff extends View {
  init(_props, cx) {
    const p = props() ?? {};
    // Keep the installed mod ID so saved diff panes, history and editor links still work.
    const Part = p.pane ? PaneHeader : p.tabs ? Tabs : p.gitDialog ? GitDialog : p.mergeEditor ? MergeEditor : p.blame ? Blame
      : p.scm || p.menu || p.confirm || p.naming || p.branchPicker || p.reviewBase || p.failure ? GitPanel : null;
    if (Part) {
      this.part = new Part();
      this.part.init(p, cx);
      return;
    }
    if (p.reviewNotes) {
      this.notes = new ReviewNotes();
      this.notes.init(p, (args) => this.gitOf(p.reviewNotes, args), cx);
      return;
    }
    if (p.filePicker) {
      this.picker = new FilePicker();
      this.picker.init(p, cx);
      return;
    }
    this.tab = p.tab ?? (p.initial ? focused()?.tab : null);
    this.pending = {};
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.splitScroll = ScrollHandle.new();
    this.stepScroll = VirtualListScrollHandle.new();
    this.fileScroll = VirtualListScrollHandle.new();
    this.hist = null; this.stepId = null; this.before = null;
    this.seen = 0; this.req = null; this.groups = []; this.cur = null; this.doc = null; this.whole = false;
    this.mode = ["split", "unified"].includes(localStorage.getItem("mode")) ? localStorage.getItem("mode") : "auto";
    this.imageSlider = localStorage.getItem("imageSlider") === "true";
    this.ignoreWhitespace = false;
    this.wrap = localStorage.getItem("wrap") !== "false";
    this.listHidden = localStorage.getItem("listHidden") === "true";
    try { this.viewed = JSON.parse(localStorage.getItem("viewed") ?? "{}") ?? {}; } catch { this.viewed = {}; }
    if (checking()) return;
    this.workChanges = new WorkingTreeChanges();
    if (settings()?.wsl) this.workReader = new ReadChannel();
    this.workChanges.listen(cx, cx => this.refreshChanges(cx));
    followFileIcons(this, cx);
    // Start the requested read immediately when Files created this pane.
    // Don't briefly reopen yesterday's checkout while waiting for first paint.
    if (!this.requests(cx, true)) {
      let last = p.initial;
      if (!last) {
        try { last = JSON.parse(localStorage.getItem("last") ?? "null"); } catch { /* nothing to restore */ }
      }
      if (last?.root && last?.source) {
        const b = last.before;
        if (last.source.kind === "history" && typeof b?.root === "string" && b.source && b.source.kind !== "history") this.before = b;
        this.take(last, cx);
      }
    }
    cx.timer.every(TICK, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (navigate(c)) continue;
        if (c === "focus") this.handle.focus();
        else this.command(c, cx);
        cx.notify();
      }
    });
  }

  // Something to remember, written at the next draw: after an `await`, `localStorage` may be
  // another copy's, the one that drew last.
  remember(name, value) { this.pending[name] = value; }

  async close() {
    if (this.part) return this.part.close?.();
    this.graph?.cards?.cancel();
    this.fileScroll?.release();
    this.workChanges?.close();
    this.workReader?.close();
    this.watchTurn = null;
    this.watching = null;
    this.watched?.cancel?.();
    this.opening = (this.opening ?? 0) + 1;
    if (this.imageCache) await images.discard(this.imageCache);
  }

  // Whether this pane's tab is the one on screen.
  shown() {
    return spaces().some((s) => s.active && s.tabs.some((t) => t.active && t.id === this.tab));
  }

  git(args) {
    return exec("git", [...READ, ...args], { cwd: this.req.root, on: this.req.on });
  }

  // The same for the request `req`, which may no longer be the one shown when it answers.
  gitOf(req, args) {
    return exec("git", [...READ, ...args], { cwd: req.root, on: req.on });
  }

  async workRequest(cx, req, args) {
    const wsl = !req.on && settings()?.wsl;
    if (!wsl || !this.workReader) return;
    const scope = JSON.stringify([wsl, req.root]);
    const stdout = await this.workReader.read(cx, scope, req.root, ["work", workDiff.SCRIPT], args);
    if (typeof stdout === "string") return { code: 0, stdout };
  }

  // A request from the Git panel, or the one kept from last time.
  take(o, cx) {
    this.toolsOpen = false;
    if (o.source.kind !== "work" || o.on || o.root !== this.req?.root) this.workReader?.close();
    if (o.source.kind === "graph") return this.showGraph(o, cx);
    this.graph?.cards?.cancel();
    this.graphOpen = false;
    const same = o.source.kind !== "branch" && this.req && this.req.root === o.root && (this.req.on ?? null) === (o.on ?? null) && sourceKey(this.req.source) === sourceKey(o.source);
    // The way back from a file's history is what the pane showed before it.
    const past = o.source.kind === "history";
    if (!past) this.before = null;
    else if (this.req && this.req.source.kind !== "history") this.before = { ...this.req, path: this.cur?.path ?? null, group: this.cur?.group ?? null, scope: this.scope };
    this.req = { root: o.root, on: o.on ?? null, source: o.source };
    this.scope = o.scope ?? "auto"; this.range = null; this.error = null;
    this.actionError = null;
    this.reviewKey = o.source.kind === "branch" ? review.storeKey(this.req) : null;
    this.want = { path: o.path ?? null, group: o.group ?? null };
    this.remember("last", JSON.stringify({ ...this.req, path: o.path ?? null, group: o.group ?? null }));
    if (!same) {
      this.fileScroll?.scroll_to_item(0);
      this.groups = []; this.cur = null; this.doc = null; this.whole = false; this.loaded = false;
      this.hist = null; this.stepId = null; this.showBoth = false;
    }
    // The commit to show: the one asked for, else the one shown, else the newest.
    this.wantStep = past ? o.pick ?? o.source.at ?? this.stepId : null;
    if (past) this.keepStep(this.wantStep);
    this.lists(cx);
    this.watch(cx);
  }

  showGraph(repo, cx) {
    this.splitDrag = null;
    const { root, on = null } = repo;
    if (this.graph?.repo.root !== root || this.graph?.repo.on !== on) {
      this.graph?.cards?.cancel();
      const target = { root, on };
      this.graph = new GraphView(target, args => this.gitOf(target, args));
    }
    this.graphOpen = true;
    this.graph.refresh(cx);
    this.remember("last", JSON.stringify({ root, on, source: { kind: "graph" } }));
  }

  findCommit(graph) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    const files = graph.rows.map(r => ({
      path: r.subject, group: r.sha, label: `${r.author} · ${r.sha.slice(0, 8)}`,
      words: [r.subject, r.author, r.sha, r.day, ...r.refs.map(ref => ref.name)].join(" "),
    }));
    this.fileChoice = { id, graph };
    openOverlay({ mod: MOD, kind: "dialog", width: 560, height: 400, props: {
      filePicker: { id, files, current: { group: graph.selected?.sha, path: graph.selected?.subject },
        title: "Git Graph", placeholder: "Find by message, branch, tag, author or SHA", none: "No matching commits" },
    } });
  }

  watch(cx) {
    const root = ["work", "history"].includes(this.req?.source.kind) && !this.req.on ? this.req.root : null;
    if (this.watching === root) return;
    this.watched?.cancel?.();
    this.watching = root;
    const turn = this.watchTurn = {};
    if (root) cx.spawn(async () => {
      try {
        while (this.watchTurn === turn) {
          this.watched = watchFolder(root);
          await this.watched;
          if (this.watchTurn === turn) this.stale = true;
        }
      } catch { if (this.watchTurn === turn) this.watching = null; }
    });
  }

  live() {
    const kind = this.req?.source?.kind;
    return !this.graphOpen && (kind === "work" || (kind === "history" && (!this.hist?.rev || this.hist.live)));
  }

  refreshChanges(cx) {
    const req = this.req;
    if (!this.live() || !this.workChanges?.pending(req, this.away)) return false;
    this.workChanges.schedule(cx,
      () => this.req === req && this.live() && !this.listing && !this.peeking && !this.hunkBusy && this.shown(),
      cx => this.refreshWork(cx));
    return true;
  }

  refreshWork(cx) {
    if (this.req.source.kind === "history" && this.hist?.rev) this.peek(cx);
    else this.lists(cx);
  }

  tick(cx) {
    if (this.graphOpen) {
      if (this.shown() && app()?.active !== false) this.graph.nearEnd(cx);
      return;
    }
    if (!this.live()) return;
    // While Herdr is not the active app the lists aren't read: a watch only marks them stale,
    // and the first tick with Herdr active again reads at once. A request (`take()`) still
    // reads at once. `app` is Herdr's `window()`, as in the Git panel.
    const win = app();
    if (win?.active === false || win?.visible === false || !this.shown()) { this.away = true; return; }
    if (this.away) { this.away = false; this.stale = true; }
    if (this.refreshChanges(cx) || this.listing || this.peeking || this.hunkBusy) return;
    // A reading that took long is not started again at once: in a big repository an agent at
    // work changes files all the time, and the readings would run back to back.
    const elapsed = Date.now() - (this.listedAt ?? 0);
    if (elapsed < (this.cost ?? 0) * 4) return;
    if (this.stale || (this.req.on ? elapsed > THERE_EVERY : elapsed > HERE_EVERY && (!this.watching || settings()?.wsl))) this.refreshWork(cx);
  }

  // The files of what is shown, in one list or two.
  lists(cx) {
    const req = this.req, s = req.source;
    // Coalesce refreshes, but never queue a new commit click behind an
    // obsolete read. Both read() and open() check the request before publishing.
    if (this.listing && (this.listing === req || s.kind !== "commit")) { this.relist = true; return; }
    this.workChanges?.begin();
    this.stale = false; this.away = false;
    this.listing = req; this.relist = false; this.listedAt = Date.now();
    cx.spawn(async (cx) => {
      try { await this.read(cx, req, s); }
      catch (e) { if (this.req === req) this.error = String(e?.message ?? e); }
      if (this.listing !== req) return;
      this.cost = Date.now() - this.listedAt;
      // Whatever happened above, the next one can start: a request for another commit ends
      // this one early, and must not leave the pane waiting for ever.
      this.listing = false;
      if (this.relist) { this.relist = false; this.lists(cx); }
      cx.notify();
    });
  }

  async read(cx, req, s) {
    if (s.kind === "history") return this.readHistory(cx, req, s);
    const files = async (label, id, args) => {
      const [names, stats] = await Promise.all([this.gitOf(req, [...DIFF, "--name-status", "-z", ...args]), this.gitOf(req, [...DIFF, "--numstat", "-z", ...args])]);
      return workDiff.group(label, id, names, stats);
    };
    let groups, preview, from = null, range = null, head = null, snapshot = null;
    if (s.kind === "commit") {
      [from] = review.sourceEnds(s);
      const wsl = settings()?.wsl;
      snapshot = commitDiff.lookup(req, wsl);
      const list = snapshot?.files ?? await commitDiff.readFiles(args => this.gitOf(req, args), s);
      if (this.req !== req) return;
      if (!snapshot) commitDiff.remember(req, wsl, list);
      if (!from) from = await this.emptyTree(req);
      groups = [{ id: "files", label: "Files", files: list }];
    } else if (s.kind === "work") {
      const wsl = !req.on && settings()?.wsl;
      // Polling must never start a reader or keep an idle reader alive.
      const batch = wsl ? async (side, path) => {
        const result = this.want && await this.workRequest(cx, req, [side, path]);
        if (result) return result;
        return sh(["-c", workDiff.SCRIPT, "work-diff", side, path], { cwd: req.root, on: req.on });
      } : null;
      const target = this.whole ? null : this.want?.path ? this.want : this.cur;
      ({ groups, head, preview } = await workDiff.read(args => this.gitOf(req, args), batch, target));
    } else if (s.kind === "branch") {
      const git = (args) => this.gitOf(req, args);
      range = await review.range(git, s, shared(review.storeKey(req))?.checkpoint ?? null, this.scope);
      from = range.from;
      const args = [from, range.tip, "--"];
      const [raw, stats, full] = await Promise.all([
        git([...DIFF, "--raw", "--no-abbrev", "-z", ...args]), git([...DIFF, "--numstat", "-z", ...args]),
        range.incremental ? git([...DIFF, "--raw", "--no-abbrev", "-z", range.fork, range.tip, "--"]) : null,
      ]);
      if (raw.code || stats.code || full?.code) throw new Error(raw.stderr.trim() || stats.stderr.trim() || full?.stderr.trim() || "Could not compare the branch.");
      const fullFiles = full ? review.rawFiles(full.stdout) : null;
      const counts = diff.parseNumstat(stats.stdout);
      groups = [{ id: "files", label: "Files", files: [...review.rawFiles(raw.stdout)].map(([path, info]) => ({ path, ...info, full: fullFiles?.get(path), ...counts[path] })) }];
    } else {
      let tip;
      [from, tip] = review.sourceEnds(s);
      // A first commit is compared with nothing: git's empty tree.
      if (!from) from = await this.emptyTree(req);
      groups = [await files("Files", "files", [from, tip, "--"])];
      if (s.kind === "stash") {
        // The files git didn't have yet are in a commit of their own, when there were any.
        const extra = await this.gitOf(req, ["rev-parse", "-q", "--verify", `${s.sha}^3`]);
        if (extra.code === 0) {
          const list = await this.gitOf(req, ["ls-tree", "-r", "-z", "--name-only", `${s.sha}^3`]);
          groups.push({ id: "untracked", label: "Untracked", files: list.stdout.split("\0").filter(Boolean).map((path) => ({ path, mark: "U" })) });
        }
      }
    }
    if (this.req !== req) return;
    this.from = from; this.range = range; this.workHead = head; this.snapshot = snapshot;
    groups = groups.filter((g) => g.files.length);
    this.groups = groups; this.error = null; this.loaded = true;
    this.prune();
    // The file asked for, else the one shown, else the first.
    const all = this.all(), want = this.want;
    this.want = null;
    const found = (w) => (w?.path ? all.find((f) => f.path === w.path && (!w.group || f.group === w.group)) ?? all.find((f) => f.path === w.path) : null);
    const next = found(want) ?? found(this.cur) ?? all[0] ?? null;
    if (!next) { this.cur = null; this.doc = null; return; }
    const other = !this.cur || next.path !== this.cur.path || next.group !== this.cur.group;
    if (other) {
      this.whole = false;
      this.cur = { group: next.group, path: next.path };
      if (s.kind === "commit") this.doc = null;
    }
    // A commit's file never changes; an uncommitted one is read again every time, since the
    // same line can be edited twice and the list would look the same.
    if (other || !this.doc || s.kind === "work") await this.open(cx, other, { preview });
  }

  // ---- one file's history

  // git's empty tree, which a first commit is compared with.
  async emptyTree(req) {
    const key = `${req.on ?? ""}|${req.root}`;
    if (this.empty?.key !== key) {
      const r = await this.gitOf(req, ["hash-object", "-t", "tree", "--stdin"]);
      if (r.code || !review.oid(r.stdout.trim())) throw new Error("Cannot read Git's empty tree.");
      this.empty = { key, tree: r.stdout.trim() };
    }
    return this.empty.tree;
  }

  // What is not committed in the file, against the last commit: { path, mark, add, del }, or
  // null. Staged or not, as one change.
  async uncommitted(req, path) {
    const args = ["HEAD", "--", path];
    const [names, stats] = await Promise.all([this.gitOf(req, [...DIFF, "--name-status", "-z", ...args]), this.gitOf(req, [...DIFF, "--numstat", "-z", ...args])]);
    if (names.code !== 0 || stats.code !== 0) return null;
    const file = diff.parseNameStatus(names.stdout)[0], count = diff.parseNumstat(stats.stdout)[path];
    // Only what `--numstat` lists too, as in the lists of files: a read doesn't refresh the index.
    return file && count ? { path, mark: file.mark, add: count.add, del: count.del } : null;
  }

  // The commits that changed the file, read from the last commit, or from the commit asked
  // for when the last commit doesn't have it behind it (a commit of another branch).
  async readHistory(cx, req, s) {
    history.check(s, review.oid);
    const git = (args) => this.gitOf(req, args);
    const tip = await git(["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
    const head = tip.code === 0 && review.oid(tip.stdout.trim()) ? tip.stdout.trim() : null;
    const within = s.at && head && (s.at === head || (await git(["merge-base", "--is-ancestor", s.at, head])).code === 0);
    const rev = s.at && !within ? s.at : head, live = Boolean(head) && rev === head;
    let steps = [], more = false, work = null;
    if (rev) {
      // As many as were listed and a page more, so the commit shown is still in the list when
      // new commits came before it, and enough to find the commit asked for.
      const had = this.hist?.steps.length ?? 0;
      const limit = Math.min(history.MOST, Math.max(history.PAGE, s.at ? history.FIND : 0, had ? had + history.PAGE : 0));
      const [log, changed] = await Promise.all([git(history.logArgs(rev, s.path, limit)), live ? this.uncommitted(req, s.path) : null]);
      if (log.code !== 0) throw new Error(log.stderr.trim() || "git log failed");
      steps = history.parseLog(log.stdout); more = steps.length >= limit && limit < history.MOST; work = changed;
    }
    const rows = history.rows(steps, work), want = this.wantStep ?? this.stepId;
    let next = rows.find((r) => r.id === want);
    // The commit asked for didn't change the file (a merge, the newer end of a comparison, a
    // branch's tip): the row to show is the last commit before it that did.
    if (!next && want && want === s.at && rev !== s.at) {
      const near = await git(history.logArgs(s.at, s.path, 1));
      const sha = near.code === 0 ? history.parseLog(near.stdout)[0]?.sha : null;
      next = rows.find((r) => r.id === sha);
    }
    if (this.req !== req) return;
    this.hist = { rev, head, live, steps, more, work, rows, full: steps.length >= history.MOST };
    this.error = null; this.loaded = true; this.range = null; this.workHead = null;
    this.wantStep = null;
    next = next ?? rows[0] ?? null;
    if (!next) { this.groups = []; this.cur = null; this.doc = null; this.stepId = null; return; }
    // A commit's change never changes: the one shown stays as it is drawn.
    if (next.id === this.stepId && this.doc && next.id !== "work") return;
    await this.showStep(cx, next.id, next.id !== this.stepId);
  }

  step() {
    return this.hist?.rows.find((r) => r.id === this.stepId) ?? null;
  }

  // Shows what one row changed in the file. The pane's lists hold that one file, with the name
  // it had then, so the diff is read and drawn as any commit's.
  async showStep(cx, id, fresh = true) {
    const row = this.hist?.rows.find((r) => r.id === id);
    if (!row) return;
    this.toolsOpen = false;
    const moved = id !== this.stepId;
    this.stepId = id; this.actionError = null;
    this.groups = [{ id: "files", label: "Files", files: [{ path: row.path, mark: row.mark, from: row.from }] }];
    this.cur = { group: "files", path: row.path };
    if (moved) { this.whole = false; this.doc = null; this.keepStep(id); this.stepScroll.scroll_to_item(this.hist.rows.indexOf(row)); }
    await this.open(cx, fresh);
  }

  // What the pane shows again after a restart: the history, its commit and the way back.
  keepStep(id) {
    this.remember("last", JSON.stringify({ ...this.req, pick: id ?? null, before: this.before }));
  }

  // The next row or the one before: `by` is 1 for the older one. Past the last row listed, the
  // next page is read first.
  stepBy(by, cx) {
    const h = this.hist, rows = h?.rows ?? [], at = rows.findIndex((r) => r.id === this.stepId);
    if (at < 0) return;
    const to = at + by;
    if (to >= rows.length) { if (h.more) this.more(cx, true); return; }
    if (to >= 0) cx.spawn(async (cx) => { await this.showStep(cx, rows[to].id); cx.notify(); });
  }

  // More of the commits, once at a time: the list is read again twice as long (history.js
  // says why not from where it ended). `go`: on to the first row that is new.
  more(cx, go = false) {
    const h = this.hist, req = this.req;
    if (!h?.more || h.paging) return;
    h.paging = true;
    cx.spawn(async (cx) => {
      try {
        const limit = Math.min(history.MOST, Math.max(history.PAGE, h.steps.length * 2));
        const log = await this.gitOf(req, history.logArgs(h.rev, req.source.path, limit));
        if (this.hist !== h || this.req !== req) return;
        if (log.code !== 0) throw new Error(log.stderr.trim() || "git log failed");
        const have = new Set(h.steps.map((s) => s.sha)), all = history.parseLog(log.stdout), fresh = all.filter((s) => !have.has(s.sha));
        h.steps.push(...fresh);
        h.full = h.steps.length >= history.MOST;
        h.more = all.length >= limit && fresh.length > 0 && !h.full;
        h.rows = history.rows(h.steps, h.work);
        if (go && fresh.length) await this.showStep(cx, fresh[0].sha);
      } catch (e) { if (this.hist === h) { h.more = false; this.actionError = String(e?.message ?? e); } }
      finally { h.paging = false; cx.notify(); }
    });
  }

  // Whether the list of commits is scrolled to within a screen of its end.
  stepsNearEnd() {
    const s = this.stepScroll, high = s.content_size().height, view = s.viewport_size().height;
    return high > 0 && view > 0 && s.offset().y + view >= high - view;
  }

  // The folder changed: whether there is a new commit, and what is not committed in the file
  // now. The commits are read again only when the last commit is another one.
  peek(cx) {
    const req = this.req, h = this.hist;
    if (!h?.live || this.listing || this.peeking) return;
    this.workChanges?.begin();
    this.stale = false; this.away = false;
    this.peeking = true;
    const began = this.listedAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const tip = await this.gitOf(req, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
        if (this.req !== req || this.hist !== h) return;
        if ((tip.code === 0 ? tip.stdout.trim() : null) !== h.head) { this.lists(cx); return; }
        const work = await this.uncommitted(req, req.source.path);
        if (this.req !== req || this.hist !== h) return;
        const had = Boolean(h.work);
        h.work = work; h.rows = history.rows(h.steps, work);
        // The row shown is gone (committed, or put back): the newest commit takes its place.
        if (this.stepId === "work" && !work) { if (h.rows[0]) await this.showStep(cx, h.rows[0].id); else { this.groups = []; this.cur = null; this.doc = null; this.stepId = null; } }
        else if (this.stepId === "work") await this.open(cx, false);
        else if (had !== Boolean(work)) this.stepScroll.scroll_to_item(Math.max(0, h.rows.findIndex((r) => r.id === this.stepId)));
        this.cost = Date.now() - began;
      } catch { /* the next look tries again */ }
      finally { this.peeking = false; cx.notify(); }
    });
  }

  // The request for the history of the file shown, or null when it has none to show: a file
  // git doesn't have yet. From a commit, that commit is the one shown first.
  historyOf(f) {
    const r = this.req, s = r?.source;
    if (!f || !s || s.kind === "history" || f.group === "untracked") return null;
    if (s.kind === "work" && (f.mark === "U" || f.mark === "A")) return null;
    const at = s.kind === "commit" ? s.sha : s.kind === "compare" ? s.to : s.kind === "branch" ? this.range?.tip : null;
    return { root: r.root, on: r.on, source: { kind: "history", path: f.path, ...(at ? { at } : {}) } };
  }

  // A new read replaces the groups. Reuse their order across the toolbar
  // and diff rows instead of copying every file for each lookup.
  all() {
    if (this.flat?.groups !== this.groups) {
      const files = this.groups.flatMap(g => g.files.map(f => ({ ...f, group: g.id })));
      this.flat = { groups: this.groups, files };
    }
    return this.flat.files;
  }

  position() {
    if (!this.cur) return -1;
    const files = this.all();
    if (this.flat.cur !== this.cur) {
      this.flat.at = files.findIndex(f => f.path === this.cur.path && f.group === this.cur.group);
      this.flat.cur = this.cur;
    }
    return this.flat.at;
  }

  file() {
    const at = this.position();
    return at < 0 ? null : this.flat.files[at];
  }

  // Reads the diff of the file shown. `fresh`: another file than before, so from its top.
  async open(cx, fresh, { preview, selected } = {}) {
    const req = this.req, s = req.source, cur = this.cur, f = this.file(), from = this.from;
    if (!f) return;
    const turn = this.opening = (this.opening ?? 0) + 1;
    const whole = this.whole, expect = this.workHead;
    const editable = s.kind === "work" && !whole && f.mark !== "U" && f.mark !== "!";
    let parsed, raw, pictures;
    const previous = this.imageCache ?? [];
    try {
      if (f.mark !== "!" && /\.(png|jpe?g|gif|webp)$/i.test(f.path)) {
        const sides = images.sides(s, f, cur.group, this.range, this.step());
        pictures = await Promise.all(sides.map(side => images.load(req, f.path, side,
          previous.find(p => p.path === f.path && p.label === side.label))));
        raw = JSON.stringify(pictures.map(p => [p.label, p.id, p.error]));
        parsed = { binary: true, hunks: [] };
      } else if (s.kind === "work" && f.mark === "U") {
        raw = await readTextFile(`${req.root}/${f.path}`, { on: req.on });
        parsed = raw === null ? { note: "This file can't be shown (too large, or gone)" } : raw.includes("\0") ? { binary: true, hunks: [] } : diff.added(raw);
      } else if (cur.group === "untracked") {
        const r = await this.gitOf(req, ["show", `${s.sha}^3:${f.path}`]);
        raw = r.stdout;
        parsed = r.code !== 0 ? { note: "This file can't be read" } : raw.includes("\0") ? { binary: true, hunks: [] } : diff.added(raw);
      } else if (s.kind === "commit" && !whole && this.snapshot?.patches.has(f.path)) {
        raw = this.snapshot.patches.get(f.path);
        parsed = diff.parse(raw);
      } else {
        const step = s.kind === "history" ? this.step() : null, context = whole ? WHOLE : CONTEXT;
        // A row's IDs become arguments of git: commit IDs and nothing else (history.js checks too).
        if (step?.sha && (!review.oid(step.sha) || (step.parent && !review.oid(step.parent)))) throw new Error("This commit can't be read.");
        // A row of a file's history: that commit against its parent, or what is not committed
        // against the last commit.
        const range = s.kind === "work" ? (cur.group === "staged" ? ["--cached"] : [])
          : s.kind === "history" ? (step?.sha ? [step.parent ?? await this.emptyTree(req), step.sha] : ["HEAD"])
          : [from, this.range?.tip ?? review.sourceEnds(s)[1]];
        let r;
        if (step?.from) {
          const pair = await this.gitOf(req, renamedArgs(range, context, step.from, f.path));
          if (!pair.code && history.paired(pair.stdout)) r = pair;
        } else if (s.kind === "work" && !whole) {
          if (preview?.path === f.path && preview.group === cur.group) r = { code: 0, stdout: preview.stdout };
          else if (selected) r = await this.workRequest(cx, req, [cur.group, f.path, "patch"]);
        }
        r ??= await this.gitOf(req, patchArgs(range, context, f.path));
        if (r.code !== 0) throw new Error(r.stderr.trim() || "git diff failed");
        raw = r.stdout;
        parsed = diff.parse(raw, s.kind === "branch", editable);
        if (parsed.conflict) parsed = { note: "This file is in conflict: open it in the editor to resolve it" };
      }
    } catch (e) {
      parsed = { note: `This diff can't be shown: ${String(e?.message ?? e)}` };
    }
    if (this.req !== req || this.cur !== cur || this.opening !== turn || this.whole !== whole) {
      if (pictures) await images.discard(pictures.filter(p => !previous.includes(p)));
      return;
    }
    if (previous.length) {
      // Only this read owns the new thumbnails. Concurrent reads can reuse the old ones.
      const retired = previous.filter(p => !pictures?.includes(p));
      if (retired.length) void images.discard(retired);
    }
    this.imageCache = pictures;
    // `sum` is of what changed, the same with three lines around it or the whole file: a
    // tick is kept with it. `raw` is of everything read: the rows are made again when it moves.
    const text = diff.hash(raw ?? ""), sum = pictures ? text : diff.changes(parsed);
    // A row of a history has no list to say how much it changed: the diff says.
    if (s.kind === "history" && this.groups[0]?.files[0]) {
      Object.assign(this.groups[0].files[0], diff.counts(parsed));
      this.flat = null; // The only in-place change to a file list.
    }
    // A file marked as viewed that changed since is to be looked at again.
    const key = this.key(f), seen = this.viewed[key];
    if (seen && s.kind === "work" && seen.h !== sum) { delete this.viewed[key]; this.keep(); }
    const state = JSON.stringify(expect);
    if (!pictures && this.doc && !fresh && this.doc.text === text && this.doc.whole === whole && this.doc.state === state) return;
    const previousChange = fresh ? 0 : this.doc?.active ?? 0;
    const hunks = parsed.hunks ?? [];
    const doc = { sum, text, whole, state, pictures, binary: Boolean(parsed.binary), cut: Boolean(parsed.cut), note: parsed.note ?? null,
      hunks, active: previousChange, oldBlob: parsed.oldBlob, expanded: new Map(), baseWidth: diff.widest({ hunks }), styles: new Map(),
      oneSided: f.mark === "A" || f.mark === "D" || f.mark === "U",
      grammar: syntax.language(f.path), colorLeft: COLOR_CHARS };
    const patches = editable ? hunks.map((_, i) => diff.hunkPatch(parsed, i)) : [];
    if (expect && patches.some(Boolean)) doc.stage = { patches, raw, expect, staged: cur.group === "staged" };
    this.buildRows(doc);
    // Which words changed, for the lines that replaced others: worked out here, not while
    // drawing, and only as far as the budget goes. Past it a changed line is all one color.
    this.styleRows(doc);
    if (s.kind === "branch") doc.anchors = review.anchors({ hunks });
    const switched = this.doc && this.doc.whole !== whole;
    this.doc = doc;
    if (switched) this.gotoChange(doc.active);
    if (fresh) {
      this.reveal = 0.5;
      this.dragImage = null;
      this.splitScroll.scroll_to_item(0);
      this.scrollGoal = this.wrap ? { doc, index: 0 } : null;
      this.scroll.scroll_to_item(0, "top");
    }
  }

  buildRows(doc) {
    Object.assign(doc, diff.displayRows(doc, doc.expanded, this.ignoreWhitespace));
    doc.edits = { unified: diff.changesIn(doc.unified), split: diff.changesIn(doc.split) };
    doc.active = Math.max(0, Math.min(doc.active, doc.edits.unified.length - 1));
    doc.widest = doc.baseWidth;
    for (const lines of doc.expanded.values()) {
      for (const line of lines) doc.widest = wrap.widen(doc.widest, line);
    }
  }

  styleRows(doc) {
    let spent = 0;
    const style = row => {
      if (typeof row.text !== "string" || doc.styles.has(lineKey(row))) return;
      let marks = null, colors = [];
      if (row.pair != null) {
        spent += Math.min(row.text.length, 600) * Math.min(row.pair.length, 600);
        if (spent <= WORDS) marks = diff.words(row.text, row.pair, this.ignoreWhitespace);
      }
      if (doc.grammar && row.text.length <= 400 && row.text.length <= doc.colorLeft) {
        doc.colorLeft -= row.text.length;
        colors = syntax.spans(row.text, doc.grammar);
      }
      doc.styles.set(lineKey(row), syntax.colorPieces(row.text, marks, colors));
    };
    for (const row of doc.unified) style(row);
    // A neutral row can have different indentation on the left.
    if (doc.hiddenWhitespace?.size) {
      for (const { left, right } of doc.split) if (left?.kind === " " && left.text !== right?.text) style(left);
    }
  }

  changes() { return this.doc?.edits?.[this.layout()] ?? []; }

  toggleWhitespace() {
    const doc = this.doc;
    if (!doc?.hunks?.length) return;
    const edit = doc.edits.unified[doc.active], line = doc.unified[edit?.start];
    this.ignoreWhitespace = !this.ignoreWhitespace;
    this.wrapJob = this.wrapReady = this.scrollGoal = this.drawn = null;
    this.buildRows(doc);
    doc.styles.clear();
    doc.colorLeft = COLOR_CHARS;
    this.styleRows(doc);
    // A filtered run can split or disappear. Follow the original line, then
    // fall forward to the next visible change if the line itself was hidden.
    const edits = doc.edits.unified;
    if (!edits.length) return this.scroll.scroll_to_item(0, "top");
    const side = line?.old != null ? "old" : "next";
    const at = line ? edits.findIndex(e => {
      if (e.hunk !== edit.hunk) return e.hunk > edit.hunk;
      for (let i = e.start; i <= e.end; i++) if (doc.unified[i][side] >= line[side]) return true;
      return false;
    }) : 0;
    this.gotoChange(at < 0 ? edits.length - 1 : at);
  }

  gotoChange(at) {
    const doc = this.doc, edits = this.changes();
    if (!edits.length) return;
    doc.active = (at + edits.length) % edits.length;
    const rows = doc[this.layout()], index = Math.max(0, edits[doc.active].start - 3);
    const plan = this.wrap && this.wrapReady?.rows === rows ? this.wrapReady.plan : null;
    this.scrollGoal = this.wrap && !plan ? { doc, rows, index } : null;
    this.scroll.scroll_to_item(plan?.starts[index] ?? index, "top");
  }

  expand(doc, row, cx) {
    if (this.doc !== doc || !doc.oldBlob || this.gapBusy) return;
    this.actionError = null;
    const rebuild = () => {
      this.buildRows(doc);
      this.styleRows(doc);
      const rows = this.layout() === "split" ? doc.split : doc.unified;
      const index = rows.findIndex((item) => item.kind === "gap" && item.hunk === row.hunk);
      if (index >= 0) {
        this.scrollGoal = this.wrap ? { doc, rows, index } : null;
        this.scroll.scroll_to_item(index);
      }
      cx.notify();
    };
    if (row.action === "hide") { doc.expanded.delete(row.hunk); rebuild(); return; }
    const visible = doc.expanded.get(row.hunk) ?? [];
    const used = [...doc.expanded.values()].reduce((total, lines) => total + lines.length, 0);
    const count = Math.min(row.count - visible.length, GAP_LINES, EXPANDED_LINES - used);
    if (count <= 0) { this.actionError = "Collapse an expanded gap to show more context."; cx.notify(); return; }
    const last = row.old + row.count - visible.length - 1, first = last - count + 1, req = this.req;
    this.gapBusy = { doc, hunk: row.hunk };
    cx.spawn(async (cx) => {
      try {
        const result = await sh(["-c", READ_CONTEXT, "git-diff-context", doc.oldBlob, String(first), String(last)], { cwd: req.root, on: req.on });
        const lines = result.stdout.replace(/\n$/, "").split("\n");
        if (result.code !== 0 || lines.length !== count) throw new Error("Could not read the unchanged lines from Git.");
        if (this.doc !== doc || this.req !== req) return;
        doc.expanded.set(row.hunk, [...lines.map((line) => diff.showLine(line.replace(/\r$/, ""))), ...visible]);
        rebuild();
      } catch (e) {
        if (this.doc === doc && this.req === req) this.actionError = String(e?.message ?? e);
      } finally {
        this.gapBusy = null;
        cx.notify();
      }
    });
  }

  stageHunk(doc, index, cx, selected = null) {
    // The visible edit ordinal may no longer refer to the same raw patch.
    if (doc.hiddenWhitespace?.has(index)) return;
    const req = this.req, cur = this.cur, stage = doc.stage, full = stage?.patches[index];
    const patch = selected === null ? full : diff.changePatch(full, selected, stage?.staged);
    if (this.doc !== doc || this.whole || req?.source.kind !== "work" || !patch || this.hunkBusy) return;
    const key = JSON.stringify([req.on, req.root]);
    if (staging.has(key)) { this.actionError = "A hunk is already being staged in this checkout."; cx.notify(); return; }
    const staged = cur.group === "staged";
    const git = (args) => this.gitOf(req, args);
    this.actionError = null;
    this.hunkBusy = { doc, index };
    staging.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const why = await guard(req.root, req.on, git, stage.expect);
        if (why) throw new Error(why);
        const now = await git(patchArgs(staged ? ["--cached"] : [], CONTEXT, cur.path));
        if (now.code !== 0 || now.stdout !== stage.raw) throw new Error("The file changed. Review the refreshed diff and try again.");
        const reverse = staged ? ["--reverse"] : [];
        let result;
        if (needsGit(req.on)) {
          const dir = `${appHome()}/data/git-diff`, file = `${dir}/hunk-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.patch`;
          await mkdir(dir, { recursive: true });
          await writeFile(file, patch);
          try { result = await sh(["-c", APPLY_FILE, "git-diff-apply", file, ...reverse], { cwd: req.root, on: req.on }); }
          finally { await unlink(file).catch(() => {}); }
        } else result = await sh(["-c", APPLY, "git-diff-apply", patch, ...reverse], { cwd: req.root, on: req.on });
        if (result.code !== 0) throw new Error(result.stderr.trim() || "Git could not apply the hunk to the index.");
        setShared(INDEX_CHANGED, { root: req.root, on: req.on ?? null, op: staged ? "unstage" : "stage", at: Date.now() });
      } catch (e) {
        if (this.req === req && this.cur === cur) this.actionError = String(e?.message ?? e);
      } finally {
        this.hunkBusy = null;
        staging.delete(key);
        if (this.req === req) this.lists(cx);
        cx.notify();
      }
    });
  }

  select(f, cx) {
    if (!f || (this.cur && this.cur.path === f.path && this.cur.group === f.group)) return;
    this.toolsOpen = false;
    this.cur = { group: f.group, path: f.path }; this.whole = false; this.doc = null; this.actionError = null;
    this.remember("last", JSON.stringify({ ...this.req, path: f.path, group: f.group }));
    cx.spawn(async (cx) => { await this.open(cx, true, { selected: true }); cx.notify(); });
  }

  stepFile(by, cx) {
    const all = this.all(), at = this.position();
    if (all.length) this.select(all[(Math.max(0, at) + by + all.length) % all.length], cx);
  }

  // ---- viewed

  key(f) {
    const r = this.req;
    return `${r.on ?? ""}|${r.root}|${sourceKey(r.source)}|${f.group}|${f.path}`;
  }

  // A commit never changes; an uncommitted file is still as it was viewed while it adds and
  // removes as many lines (open() looks closer, at the text, when the file is shown).
  isViewed(f) {
    if (this.range) return this.reviewState?.viewed?.[this.reviewFileKey(f)] === f.signature;
    const v = this.viewed[this.key(f)];
    if (!v) return false;
    return this.req.source.kind !== "work" || (v.a === (f.add ?? 0) && v.d === (f.del ?? 0));
  }

  viewedCount() {
    const files = this.all();
    // Branch marks are shared with other views and can change outside keep().
    if (this.range || this.flat.viewed == null) {
      const count = files.reduce((n, file) => n + (this.isViewed(file) ? 1 : 0), 0);
      if (!this.range) this.flat.viewed = count;
      return count;
    }
    return this.flat.viewed;
  }

  keep() {
    if (this.flat) this.flat.viewed = null;
    const keys = Object.keys(this.viewed);
    for (const k of keys.slice(0, Math.max(0, keys.length - VIEWED_MOST))) delete this.viewed[k];
    this.remember("viewed", JSON.stringify(this.viewed));
  }

  // Marks of uncommitted files that changed since go, so the list says so at once.
  prune() {
    if (this.req.source.kind !== "work") return;
    let any = false;
    for (const f of this.all()) {
      const k = this.key(f), v = this.viewed[k];
      if (v && (v.a !== (f.add ?? 0) || v.d !== (f.del ?? 0))) { delete this.viewed[k]; any = true; }
    }
    if (any) this.keep();
  }

  mark(cx) {
    const f = this.file();
    if (!f || !this.doc) return;
    if (this.range) {
      const state = shared(this.reviewKey) ?? {}, viewed = { ...state.viewed }, key = this.reviewFileKey(f);
      const had = viewed[key] === f.signature;
      if (had) delete viewed[key]; else viewed[key] = f.signature;
      if (this.range.incremental) {
        const fullKey = JSON.stringify(["full", f.path]);
        if (!had) review.markSince(viewed, f, fullKey);
        else if (viewed[fullKey] === f.full?.signature) delete viewed[fullKey];
      }
      this.updateReview({ ...state, viewed });
      if (!had) this.nextUnread(cx);
      return;
    }
    const k = this.key(f);
    if (this.isViewed(f)) { delete this.viewed[k]; this.keep(); return; }
    this.viewed[k] = this.req.source.kind === "work" ? { a: f.add ?? 0, d: f.del ?? 0, h: this.doc.sum } : 1;
    this.keep();
    this.nextUnread(cx);
  }

  nextUnread(cx) {
    // On to the next file not viewed yet, when there is one.
    const all = this.all(), at = this.position();
    for (let i = 1; i < all.length; i++) {
      const next = all[(at + i) % all.length];
      if (!this.isViewed(next)) return this.select(next, cx);
    }
  }

  reviewFileKey(f) {
    return JSON.stringify([this.range.incremental ? "since" : "full", f.path]);
  }

  updateReview(state) {
    this.reviewState = state;
    setShared(this.reviewKey, state);
  }

  checkpoint(cx) {
    const range = this.range, state = shared(this.reviewKey) ?? {};
    if (!range || state.checkpoint?.tip === range.tip && state.checkpoint.fork === range.fork) return;
    if (JSON.stringify(state.checkpoint ?? null) !== JSON.stringify(range.checkpoint ?? null)) {
      this.take({ ...this.req, path: this.cur?.path }, cx);
      return;
    }
    const checkpoint = { tip: range.tip, fork: range.fork };
    this.updateReview({ ...state, checkpoint });
    this.take({ ...this.req, path: this.cur?.path, scope: "full" }, cx);
  }

  reviewNotes(choices) {
    if (!this.range) return;
    const { root, on, source } = this.req, { tip, fork, from } = this.range;
    const file = this.file();
    openOverlay({ mod: MOD, kind: "dialog", width: 550, height: choices ? 215 : 400, props: {
      reviewNotes: { key: this.reviewKey, root, on, source, tip, fork, from,
        ...(choices ? { choices, path: file.path, signature: file.signature } : {}) },
    } });
  }

  noteLine(row, split) {
    if (!this.range || !row || !this.doc?.anchors) return;
    const { anchors } = this.doc, choices = [];
    if (split) {
      if (row.left?.kind === "-") choices.push(anchors.get("old" + row.left.n));
      if (row.right?.kind === "+") choices.push(anchors.get("new" + row.right.n));
    } else if (row.kind === "-") choices.push(anchors.get("old" + row.old));
    else if (row.kind === "+") choices.push(anchors.get("new" + row.next));
    const usable = choices.filter(Boolean);
    if (usable.length) this.reviewNotes(usable);
  }

  // ---- commands

  canSlide() {
    const pictures = this.doc?.pictures;
    return pictures?.length === 2 && pictures.every(p => p.asset);
  }

  // Long lines wrap together, so a single long line need not collapse both editors.
  layout() {
    if (this.imageSlider && this.canSlide()) return "slider";
    if (this.mode !== "auto") return this.mode;
    const min = this.doc?.pictures ? WIDE : Math.max(WIDE, RULER + DIVIDER + 2 * (NUMBER + MIN_COLUMNS * CHAR));
    return this.diffWidth() >= min && this.doc && !this.doc.oneSided ? "split" : "unified";
  }

  // The pane's width in its own pixels: the size comes in the window's, which at a zoom are
  // more of them.
  width() { return (this.size?.width ?? 0) / (Number(settings()?.zoom) || 1); }

  height() { return (this.size?.height ?? 0) / (Number(settings()?.zoom) || 1); }

  narrow() { return this.size ? this.width() < NARROW : false; }

  listShown() {
    const show = this.sharedList && !this.hist ? this.showBoth : !this.listHidden;
    return !this.narrow() && Boolean(show && (this.hist ? this.hist.rows.length : this.groups.length));
  }

  diffWidth() { return this.width() - (this.listShown() ? LIST : 0); }

  // Store the preferred proportion on this pane. A temporary lack of space
  // (e.g. opening the file list) only constrains the displayed widths.
  splitLayout() {
    const pictures = this.doc.pictures;
    const width = Math.max(0, this.diffWidth() - DIVIDER - (pictures ? 0 : RULER));
    const min = Math.min(width / 2, pictures ? 72 : Math.ceil(NUMBER + 8 * CHAR + 10));
    const left = Math.max(min, Math.min(width - min, width * (this.splitRatio ?? 0.5)));
    const right = width - left;
    const code = Math.min(left, right) - NUMBER;
    // Both editors share one horizontal scroll handle. The narrower editor
    // determines the range, and the wider editor gets matching trailing space.
    const overflow = !pictures && !this.wrap && code > 0 ? Math.max(0, (this.doc.widest + 2) * CHAR - code) : 0;
    return { width, min, left, right, overflow };
  }

  // One hit area over the viewport, independent of recycled virtual rows.
  splitHandle(t, { width, min, left }) {
    const drag = this.splitDrag;
    const resize = (x, done, cx) => {
      if (this.splitDrag !== drag || drag.doc !== this.doc) return;
      if (x != null) {
        const next = Math.max(min, Math.min(width - min, drag.left + (x - drag.x) / drag.zoom));
        if (!done && next === drag.last) return;
        if (next !== drag.last) this.splitRatio = next / width;
        drag.last = next;
      }
      if (done) this.splitDrag = null;
      cx.notify();
    };
    return div().id("gd-split-grip").absolute().top(0).bottom(0).left(left - 3).w(DIVIDER + 6)
      .cursor_col_resize().tooltip("Drag to resize · Double-click for equal widths")
      .hover(s => s.bg(t.accent + "55"))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count > 1) {
          this.splitRatio = 0.5;
          this.splitDrag = null;
        } else {
          this.splitDrag = { doc: this.doc, x: e.position.x, left, last: left, width, zoom: Number(settings()?.zoom) || 1 };
        }
        cx.notify();
      })
      .when(drag, el => el.bg(t.accent + "66")
        .on_window_mouse_move((e, cx) => {
          if (e.pressed_button === "left") resize(e.position.x, false, cx);
          else resize(null, true, cx);
        })
        .on_window_mouse_up("left", (e, cx) => resize(e.position.x, true, cx)));
  }

  command(name, cx) {
    this.toolsOpen = false;
    if (name === "zoom" || name === "close-pane") {
      const pane = this.ownPane();
      if (pane) run(name === "zoom" ? "pane.zoom" : "pane.close", { pane: pane.pane });
      return;
    }
    if (name === "graph" || (this.graphOpen && name === "back")) {
      if (this.graphOpen) {
        const repo = this.graph.repo;
        if (this.req?.root === repo.root && this.req.on === repo.on) {
          this.graph.cards?.cancel();
          this.graphOpen = false;
          this.remember("last", JSON.stringify({ ...this.req, ...this.cur, pick: this.stepId, before: this.before }));
          if (this.req.source.kind === "work") this.lists(cx);
        } else this.take({ ...repo, source: { kind: "work" } }, cx);
      } else if (this.req) this.showGraph(this.req, cx);
      return;
    }
    if (this.graphOpen) return this.graph.command(name, cx, this);
    if (name === "ignore-whitespace") return this.toggleWhitespace();
    if (name === "work" && this.req) return this.take({ ...this.req, source: { kind: "work" } }, cx);
    if (name === "next-change" || name === "prev-change") {
      return this.gotoChange((this.doc?.active ?? 0) + (name === "next-change" ? 1 : -1));
    }
    if ((name === "stage-change" || name === "stage-edit") && this.doc) {
      const edits = this.changes(), change = edits[this.doc.active];
      if (!change || this.doc.hiddenWhitespace?.has(change.hunk)) return;
      const selected = name === "stage-edit" ? this.doc.active - edits.findIndex(e => e.hunk === change.hunk) : null;
      this.stageHunk(this.doc, change.hunk, cx, selected);
      return;
    }
    if (name === "review-refresh" || name === "review-scope") {
      if (!this.reviewKey) return;
      const scope = name === "review-refresh" ? "auto" : this.range?.incremental ? "full" : "since";
      this.take({ ...this.req, path: this.cur?.path, scope }, cx);
    } else if (name === "checkpoint" && this.range) this.checkpoint(cx);
    else if (name === "review-notes") this.reviewNotes();
    else if (name === "history") { const ask = this.historyOf(this.file()); if (ask) this.take(ask, cx); }
    else if (name === "back") { if (this.before) this.take(this.before, cx); }
    else if (this.hist && (name === "next" || name === "prev")) this.stepBy(name === "next" ? 1 : -1, cx);
    else if (name === "next") this.stepFile(1, cx);
    else if (name === "prev") this.stepFile(-1, cx);
    else if (name === "viewed") { if (!this.hist) this.mark(cx); }
    else if (name === "files") this.pickFile();
    else if (name === "toggle-list" && !this.narrow()) {
      if (this.sharedList && !this.hist) this.showBoth = !this.showBoth;
      else {
        this.listHidden = !this.listHidden;
        this.remember("listHidden", String(this.listHidden));
      }
    } else if (name === "wrap") {
      this.wrap = !this.wrap;
      this.remember("wrap", String(this.wrap));
      const drawn = this.drawn, ready = this.wrapReady;
      if (!this.wrap) {
        this.scrollGoal = null;
        if (drawn?.plan) this.reflow(drawn.rows, null);
      } else if (ready && ready.rows === drawn?.rows) this.reflow(ready.rows, ready.plan);
    } else if (["mode", "unified", "split", "slider", "auto"].includes(name)) {
      const pair = this.canSlide();
      if (name === "slider" && !pair) return;
      if (name === "mode") {
        const choices = pair ? ["unified", "split", "slider"] : ["unified", "split"];
        name = choices[(choices.indexOf(this.layout()) + 1) % choices.length];
      }
      if (pair) {
        this.imageSlider = name === "slider";
        this.remember("imageSlider", String(this.imageSlider));
        this.dragImage = null;
      }
      if (name !== "slider") {
        this.mode = name;
        this.remember("mode", name);
        if (!pair) this.gotoChange(this.doc?.active ?? 0);
      }
    } else if (name === "whole") {
      if (!this.cur || this.doc?.pictures) return;
      this.whole = !this.whole;
      cx.spawn(async (cx) => { await this.open(cx, false); cx.notify(); });
    } else if (name === "edit") this.edit();
  }

  pickFile() {
    // In a file's history the list is of its commits: a row is found by its subject, its
    // author or the start of its ID.
    const steps = this.hist?.rows;
    const files = steps
      ? steps.map((r) => ({ path: r.subject, group: r.id, label: r.line, words: `${r.subject} ${r.author ?? ""} ${r.sha ?? ""}` }))
      : this.groups.flatMap((g) => g.files.map((f) => ({ path: f.path, group: g.id, label: g.id === "files" ? "" : g.label })));
    if (!files.length) return;
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    this.fileChoice = { id, req: this.req };
    const step = steps ? this.step() : null;
    openOverlay({ mod: MOD, kind: "dialog", width: 500, height: 386, props: {
      filePicker: { id, files, current: steps ? { path: step?.subject, group: step?.id } : this.cur, ...(steps ? { title: "Commits", placeholder: "Find a commit", none: "No matching commits" } : {}) },
    } });
  }

  filePicked(cx) {
    const choice = this.fileChoice, result = choice && shared(FILE_PICK);
    if (!result || result.target !== choice.id) return;
    this.fileChoice = null;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared(FILE_PICK)?.target === choice.id) setShared(FILE_PICK, null);
      if (choice.graph) {
        const row = choice.graph.rows.find(r => r.sha === result.group);
        if (row && this.graphOpen && this.graph === choice.graph) choice.graph.select(row, cx, true);
        return;
      }
      if (choice.req !== this.req) return;
      if (this.hist) await this.showStep(cx, result.group);
      else this.select(this.all().find((file) => file.path === result.path && file.group === result.group), cx);
      cx.notify();
    });
  }

  // The file as it is now, in the tab's editor, at the first line that changed.
  edit() {
    const f = this.file(), r = this.req;
    if (!f || !this.tab) return;
    const here = panes().filter((p) => p.tab === this.tab), editor = here.find((p) => p.mod === EDITOR);
    const me = here.find((p) => p.mod === MOD) ?? here[0];
    if (!editor && !me) return;
    const first = this.doc?.edits.unified[this.doc.active];
    const line = first ? this.doc.unified[first.start + first.del]?.next ?? this.doc.unified[first.start].old : null;
    // In a history, the file by the name it has now, whatever it was called in the commit shown.
    const path = r.source.kind === "history" ? r.source.path : f.path;
    setShared(`${EDITOR}.open`, { tab: this.tab, path: `${r.root}/${path}`, on: r.on ?? null, at: Date.now(), ...(line && r.source.kind === "work" ? { select: { line, start: 0, end: 0 } } : {}) });
    if (editor) run("pane.focus", { pane: editor.pane });
    else run("pane.split", { pane: me.pane, direction: "down", mod: EDITOR, props: { tab: this.tab } });
  }

  // Names the pane TITLE, once, when it has no name: a name someone gave it stays. From render(),
  // so a step later (a command is not run inside the draw).
  title(cx) {
    if (this.titled || !this.tab || checking()) return;
    const me = panes().find((p) => p.mod === MOD && p.tab === this.tab);
    if (!me) return;
    this.titled = true;
    if (!me.name) cx.spawn(async (cx) => { await cx.sleep(0); run("pane.rename", { pane: me.pane, name: TITLE }); });
  }

  // What the Git panel left in shared state, for this tab's pane.
  requests(cx, starting = false) {
    const o = shared(OPEN);
    if (!o || o.tab !== this.tab || o.at === this.seen || typeof o.root !== "string" || !o.source) return false;
    this.seen = o.at;
    const fresh = Date.now() - o.at < FRESH;
    if (fresh && starting) this.take(o, cx);
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared(OPEN)?.at === o.at) setShared(OPEN, null);
      if (fresh && this.seen === o.at) {
        if (!starting) this.take(o, cx);
        const pane = this.ownPane();
        if (o.maximize && pane && !pane.zoomed) run("pane.zoom", { pane: pane.pane });
      }
      cx.notify();
    });
    return fresh;
  }

  // The pane became the focused one: Herdr gives a mod pane no keyboard by that, so it is
  // taken here, a moment later.
  arrived(cx) {
    const me = panes().find((p) => p.mod === MOD && p.tab === this.tab);
    const now = Boolean(me?.focused);
    if (now && !this.wasFocused) cx.timer.after(60, () => this.handle.focus());
    this.wasFocused = now;
  }

  // ---- drawing

  ownPane() {
    return panes().find(p => p.mod === MOD && p.tab === this.tab);
  }

  paneControls(t) {
    const here = panes().filter(p => p.tab === this.tab);
    const me = here.find(p => p.mod === MOD);
    if (!me) return div();
    return h_flex().flex_none().items_center().gap(2)
      .when(here.length > 1, el => el.child(this.button(t, "gd-zoom", me.zoomed ? "mods/pane/unzoom.svg" : "mods/pane/zoom.svg",
        me.zoomed ? "Restore split panes" : "Maximize Git pane", "zoom")))
      .child(this.button(t, "gd-close-pane", "mods/pane/close.svg", "Close Git pane", "close-pane"));
  }

  fileGlyph(t, path) {
    return this.fileIcons ? image(fileIcon(this.fileIcons, path, { light: isLight(t.background) })).size(14).flex_none()
      : svg(CHROME("file-text")).size(14).flex_none().text_color(t.muted);
  }

  button(t, id, icon, tip, name, o = {}) {
    return h_flex().id(id).flex_none().h(23).px(o.label ? 6 : 5).gap(4).items_center().rounded(4).text_size(11.5)
      .when(Boolean(o.menu), e => e.w_full().h(27).px(8).gap(8).text_size(13))
      .accessibility_label(tip).tooltip(tip).cursor_pointer()
      .text_color(o.on ? t.accent : o.menu ? t.foreground : t.muted).when(Boolean(o.on), e => e.bg(t.accent + "1b"))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.command(name, cx);
        if (name === "close-pane") return;
        if (name !== "review-notes") this.handle.focus();
        cx.notify();
      })
      .when(Boolean(icon), (e) => e.child(svg(icon).size(13).flex_none()))
      .when(Boolean(o.label), (e) => e.child(div().min_w(0).truncate().child(o.label)));
  }

  // The file is the picker. Keep the complete path and revision context
  // available even when the pane is too narrow to show both endpoints.
  fileTitle(t, f, step, ends, width) {
    const s = this.req?.source, past = s?.kind === "history";
    const path = past ? s.path : f?.path;
    const title = !s ? "Diff" : past ? "History" : s.kind === "work" ? "Uncommitted changes"
      : s.kind === "branch" ? review.branchName(s.branch) + " against " + review.branchName(s.base)
      : s.title || (s.kind === "compare" ? s.from.slice(0, 8) + " → " + s.to.slice(0, 8) : s.sha.slice(0, 8));
    if (!f) return div().id("gd-title").flex_1().min_w(0).truncate().font_medium()
      .tooltip(path || title).child(path ? base(path) : title);
    const detail = past ? step?.subject : s.kind === "branch" || s.kind === "stash" ? title : parent(path);
    const total = past ? this.hist.rows.length : this.all().length;
    const at = past ? this.hist.rows.indexOf(step) : this.position();
    const pick = total > 1, more = past && (this.hist.more || this.hist.full);
    const tip = [path, ends, title, s.sub, step?.subject, step?.sub, base(this.req.root),
      pick && `${at + 1} / ${total}${more ? "+" : ""} · Choose a ${past ? "commit" : "changed file"} (F)`].filter(Boolean).join("\n");
    return h_flex().id(past ? "gd-current-step" : "gd-current-file").flex_1().min_w(0).overflow_hidden()
      .h(26).gap(6).items_center().tooltip(tip)
      .when(pick, e => e.px(4).rounded(4).cursor_pointer().hover(x => x.bg(t.hover))
        .on_click(() => this.pickFile()))
      .when(width >= 350, e => e.child(this.fileGlyph(t, path)))
      .child(div().min_w(0).truncate().text_ellipsis_middle().text_size(13).font_medium().child(base(path)))
      .when(pick, e => e.child(svg(CHROME("chevron-down")).size(10).flex_none().text_color(t.muted)))
      .when(f.mark !== "M" && width >= 400, e => e.child(div().flex_none().text_size(11).text_color(markColor(t, f.mark)).child(f.mark)))
      .when(width >= 400, e => e.child(lineCounts(t, f)))
      .when(Boolean(detail) && width >= 540, e => e.child(div().flex_1().min_w(0).truncate()
        .when(!past, el => el.text_ellipsis_start()).text_size(12).text_color(t.git_secondary ?? t.dim).child(detail)));
  }

  // Keep a single fixed-height strip for text, pictures and loading states.
  // A control lives either on the strip or in the menu, with the same command.
  head(t) {
    const s = this.req?.source, f = this.file(), step = this.step(), past = s?.kind === "history";
    const width = this.width(), mode = this.layout(), doc = this.doc;
    const filtering = this.ignoreWhitespace && Boolean(doc?.hunks?.length);
    const row = h_flex().id("gd-toolbar").flex_none().h(TOOLBAR).px(7).gap(3).items_center()
      .border_b(1).border_color(t.border).bg(t.surface);
    const menu = this.toolsOpen ? v_flex().id("gd-actions").w(248).max_h(420).overflow_y_scrollbar()
      .p(5).gap(1).rounded(6).bg(t.popover ?? t.background).border_1().border_color(t.border) : null;
    const action = (show, id, icon, tip, { name = id, label, on } = {}) => {
      if (show) row.child(this.button(t, "gd-" + id, icon, tip, name, { label, on }));
      else if (menu) menu.child(this.button(t, "gd-" + id, icon, tip, name, { label: tip, on, menu: true }));
    };
    const divider = () => div().flex_none().w(1).h(15).mx(3).bg(t.border);
    if (past && this.before) action(true, "back", CHROME("chevron-left"), "Back (B)");
    const ends = f ? diff.revisions(s, f, step, this.range).join(" → ") : "";
    row.child(this.fileTitle(t, f, step, ends, width));

    if (f) {
      const edits = this.changes(), change = edits[doc?.active];
      const stage = doc?.stage, canStage = Boolean(change && stage?.patches[change.hunk]);
      if (!this.reviewKey && width >= (canStage ? 900 : 680))
        row.child(div().id("gd-revisions").flex_none().px(6).text_size(11.5).text_color(t.muted).child(ends));
      if (change && edits.length > 1) {
        const show = width >= 480;
        action(show, "up", ICON("up"), "Previous change (Shift+F7)", { name: "prev-change" });
        if (show) {
          const start = doc.unified[doc.edits.unified[doc.active].start];
          const line = "Line " + (start.old ?? start.next) + "  " + (doc.hunks[change.hunk]?.note || "");
          row.child(div().id("gd-change-count").flex_none().text_size(11.5).text_color(t.muted)
            .tooltip(line.trim()).child(`${doc.active + 1} / ${edits.length}`));
        }
        action(show, "down", ICON("down"), "Next change (F7)", { name: "next-change" });
      }
      if (canStage) {
        const verb = stage.staged ? "Unstage" : "Stage";
        if (this.hunkBusy) row.child(div().flex_none().text_color(t.muted).child("Updating…"));
        else if (doc.hiddenWhitespace?.has(change.hunk)) {
          action(width >= 550, "show-whitespace", null, "Show all changes before " + (stage.staged ? "unstaging" : "staging"),
            { name: "ignore-whitespace", label: "Show whitespace" });
        } else {
          const together = edits.reduce((n, e) => n + Number(e.hunk === change.hunk), 0);
          if (together > 1) action(width >= 680, "stage-edit", null, verb + " highlighted change", { label: verb + " Change" });
          action(width >= 550, "stage", null, `${verb} Hunk · ${together} ${together === 1 ? "change" : "changes"}`,
            { name: "stage-change", label: verb + " Hunk" });
        }
      }
      if ((width >= 480 && edits.length > 1) || (width >= 550 && canStage)) row.child(divider());
      if (width < 540) action(width >= 320, "mode", mode === "slider" ? null : ICON(mode), "Switch diff layout (S)",
        { label: mode === "slider" ? "↔" : "" });
      else {
        action(true, "unified", ICON("unified"), "Unified diff (S)", { on: mode === "unified" });
        action(true, "split", ICON("split"), "Side by side (S)", { on: mode === "split" });
        if (this.canSlide()) action(true, "slider", null, "Drag to compare images (S)", { label: "Slider", on: mode === "slider" });
      }
      if (this.mode !== "auto" || mode === "slider") action(false, "auto", null, "Fit layout automatically");
      if (doc?.hunks?.length) action(false, "ignore-whitespace", filtering ? CHROME("check") : null,
        "Ignore Whitespace", { on: filtering });
      if (!doc?.pictures) action(width >= 600, "whole", ICON("whole"), this.whole ? "Collapse unchanged lines (W)" : "Show whole file (W)", { on: this.whole });
      if (f.mark !== "D") action(width >= 980, "edit", ICON("edit"), "Open in editor (O)");
      if (menu && this.historyOf(f)) action(false, "history", CHROME("clock"), "File history (H)");
      if (!past && (menu || width >= 800)) {
        const viewed = this.isViewed(f);
        const tip = (viewed ? "Unmark viewed (V)" : "Mark viewed (V)") + " · " + this.viewedCount() + "/" + this.all().length;
        action(width >= 800, "viewed", CHROME("check"), tip, { on: viewed });
      }
      if ((past ? this.hist?.rows.length : this.all().length) > 1) {
        action(false, "prev", CHROME("chevron-left"), past ? "Newer commit (K)" : "Previous file (K)");
        action(false, "next", CHROME("chevron-right"), past ? "Older commit (J)" : "Next file (J)");
      }
    }
    if (s) {
      if (menu && f) menu.child(div().w_full().h(1).my(3).flex_none().bg(t.border));
      if (!this.narrow() && this.all().length) action(false, "toggle-list", CHROME("panel-left"),
        `${this.listShown() ? "Hide" : "Show"} ${past ? "commit" : "file"} list`);
      action(false, "graph", ICON("graph"), "Git Graph (G)");
      if (s.kind !== "work" && !past) action(false, "work", CHROME("git-compare"), "Uncommitted changes");
      row.child(Popover.new("gd-more").anchor("top_right").open(Boolean(menu))
        .on_open_change((open, cx) => { this.toolsOpen = open; cx.notify(); })
        .trigger(h_flex().id("gd-more-button").size(24).rounded(4).items_center().justify_center().cursor_pointer()
          .tooltip(filtering ? "More diff actions · Ignoring whitespace" : "More diff actions")
          .accessibility_label("More diff actions").text_color(filtering ? t.accent : t.muted)
          .hover(e => e.bg(t.hover).text_color(t.foreground)).child(svg(ICON("more")).size(15)))
        .content(menu ?? div()));
    }
    return row.child(this.paneControls(t));
  }

  reviewBar(t) {
    const r = this.range, state = this.reviewState ?? {}, count = (state.notes ?? []).length;
    const marked = r && state.checkpoint?.tip === r.tip && state.checkpoint.fork === r.fork;
    return v_flex().flex_none().px(8).py(4).gap(3).border_b(1).border_color(t.border)
      .child(h_flex().flex_wrap().items_center().gap(4)
        .child(this.button(t, "gd-refresh-review", null, "Read both branch tips again", "review-refresh", { label: "Refresh" }))
        .when(Boolean(r?.since), (e) => e.child(this.button(t, "gd-scope", null, "Switch the comparison range", "review-scope",
          { label: r.incremental ? "Show whole branch" : "Since my last review" })))
        .when(Boolean(r && !marked), (e) =>
          e.child(this.button(t, "gd-checkpoint", null, "Remember the displayed branch tip", "checkpoint", { label: "Mark this revision reviewed" })))
        .when(Boolean(r), (e) => e.child(this.button(t, "gd-notes", null, "Read and copy saved feedback. Click a changed line to add a note.", "review-notes",
          { label: count ? "Notes (" + count + ")" : "Notes" }))))
      .when(Boolean(r), (e) => e.child(div().text_size(11).text_color(t.dim)
        .child((r.incremental ? "Since your review" : "Whole branch") + " · " + r.from.slice(0, 7) + " → " + r.tip.slice(0, 7) + (r.notice ? " · " + r.notice : ""))));
  }

  list(t) {
    const groups = this.groups, files = this.all();
    // Reuse the navigation order. Only grouped lists need additional heading rows.
    if (!this.flat.rows && groups.length === 1 && groups[0].id === "files") this.flat.rows = files;
    if (!this.flat.rows) {
      this.flat.rows = [];
      let at = 0;
      for (const group of groups) {
        this.flat.rows.push(group);
        for (let i = 0; i < group.files.length; i++) this.flat.rows.push(files[at++]);
      }
    }
    const rows = this.flat.rows, wide = LIST - 13;
    const key = row => row.files ? row.id : row.group + "/" + row.path;
    const list = v_virtual_list("gd-files", rows.length, FILE_ROW, i => key(rows[i]), range =>
      rows.slice(range.start, range.end).map((f, i) => {
        const row = h_flex().w(wide).h(FILE_ROW).min_w(0).flex_none().gap(6).items_center();
        if (f.files) return row.px(9)
          .child(div().truncate().font_semibold().text_size(12).text_color(t.muted).child(f.label))
          .child(div().flex_none().text_size(11.5).text_color(t.git_secondary ?? t.dim).child(String(f.files.length)));
        const on = this.cur?.path === f.path && this.cur?.group === f.group, viewed = this.isViewed(f);
        return row.id(`gd-f-${f.group}-${range.start + i}`).px(8).rounded(4).cursor_pointer().tooltip(f.path)
          .when(on, e => e.bg(t.list_selection ?? t.selected)).hover(s => s.bg(t.hover))
          .child(this.fileGlyph(t, f.path))
          .child(fileLabel(t, f.path, { viewed }))
          .when(viewed, e => e.child(svg(CHROME("check")).size(12).flex_none().text_color(t.added)))
          .child(div().w(13).flex_none().text_center().text_size(11.5).font_medium().text_color(markColor(t, f.mark)).child(f.mark));
      })).track_scroll(this.fileScroll).size_full().on_item_click((id, cx) => {
        if (groups !== this.groups) return;
        const slash = id.indexOf("/");
        if (slash < 0) return;
        const group = id.slice(0, slash), path = id.slice(slash + 1);
        const file = files.find(f => f.group === group && f.path === path);
        if (!file) return;
        this.select(file, cx);
        this.handle.focus();
        cx.notify();
      });
    return div().w(LIST).flex_none().h_full().relative().bg(t.chrome).border_r(1).border_color(t.border)
      .child(div().absolute().inset_0().p(6).child(list))
      .child(Scrollbar.vertical("gd-files").viewport_from_layout().absolute().inset_0());
  }

  // The commits of a file's history, in the place of the list of files: newest first, each
  // with its subject, and under it who made it and when.
  timeline(t) {
    const h = this.hist, rows = h.rows, tail = h.more || h.full ? 1 : 0;
    // A virtual list can size a row from what is in it: each is as wide as the column, so a
    // long subject is cut. A row has no hover and no handler of its own: the list has one.
    const wide = LIST - 13;
    const list = v_virtual_list("gd-steps", rows.length + tail, STEP, (i) => rows[i]?.id ?? "more", (range) => {
      const out = [];
      for (let i = range.start; i < range.end; i++) {
        const r = rows[i];
        if (!r) {
          out.push(h_flex().w(wide).h(STEP).flex_none().px(8).items_center().text_size(11).text_color(h.more ? t.muted : t.dim)
            .when(h.more, (e) => e.cursor_pointer())
            .child(h.more ? (h.paging ? "Reading…" : "Load older commits") : `Only the newest ${history.MOST} commits are listed`));
          continue;
        }
        const on = r.id === this.stepId, changed = r.mark !== "M";
        out.push(v_flex().w(wide).h(STEP).flex_none().overflow_hidden().px(8).justify_center().gap(1).rounded(6).cursor_pointer()
          .when(on, (e) => e.bg(t.list_selection ?? t.selected))
          .child(div().w_full().truncate().text_color(r.id === "work" ? t.muted : t.foreground).child(r.subject || "(no subject)"))
          .child(h_flex().w_full().gap(6).items_center().text_size(11).text_color(t.dim)
            .child(div().flex_1().min_w(0).truncate().child(r.line))
            // What the commit did to the file, when it was more than an edit.
            .when(changed, (e) => e.child(div().flex_none().text_color(markColor(t, r.mark)).child(r.mark === "A" ? "Added" : r.mark === "D" ? "Deleted" : r.mark === "R" ? "Renamed" : r.mark)))));
      }
      return out;
    }).track_scroll(this.stepScroll).size_full()
      .on_item_click((key, cx) => {
        if (h !== this.hist) return;
        this.handle.focus();
        if (key === "more") this.more(cx);
        else cx.spawn(async (cx) => { await this.showStep(cx, key); cx.notify(); });
        cx.notify();
      });
    return div().w(LIST).flex_none().h_full().relative().border_r(1).border_color(t.border)
      // A scroll area doesn't stop the wheel: near the end, the next page is read by itself.
      .child(div().id("gd-steps-area").absolute().inset_0().p(6).on_scroll_wheel((_e, cx) => { if (this.stepsNearEnd()) this.more(cx); }).child(list))
      .child(Scrollbar.vertical("gd-steps").viewport_from_layout().absolute().inset_0());
  }

  // Match the markers to visual (wrapped) rows. Coalesce very dense changes
  // so that a large patch does not generate thousands of native elements.
  overview(t, doc, plan, count) {
    const edits = this.changes(), markers = new Map();
    const visibleRows = Math.floor((this.scroll.viewport_size().height || this.height() - TOOLBAR) / ROW);
    const position = i => (plan?.starts[i] ?? i) / Math.max(count, visibleRows);
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i], key = Math.floor(position(e.start) * 240);
      if (markers.get(key)?.i !== doc.active) markers.set(key, { i, e });
    }
    return div().id("gd-overview").w(RULER).h_full().relative().flex_none().bg(t.surface).cursor_pointer()
      .on_mouse_down("left", (event, cx) => {
        if (this.doc !== doc || !event.bounds?.height || !event.local_position) return;
        const y = event.local_position.y / event.bounds.height;
        let distance = Infinity, nearest = 0;
        edits.forEach((edit, i) => {
          const d = Math.max(0, position(edit.start) - y, y - position(edit.end + 1));
          if (d < distance) { distance = d; nearest = i; }
        });
        this.gotoChange(nearest);
        this.handle.focus(); cx.stop_propagation(); cx.notify();
      })
      .children([...markers.values()].map(({ i, e }) => {
        const tint = e.add && e.del ? t.git_modified ?? t.ansi4 : e.add ? t.added : t.deleted;
        return div().absolute().top(`${100 * position(e.start)}%`).h(`${100 * (position(e.end + 1) - position(e.start))}%`)
          .min_h(4).left(i === doc.active ? 1 : 4).right(1).bg(tint);
      }));
  }

  // The text of one line: in pieces where words changed, so those are colored stronger.
  text(doc, line, t, part, ends) {
    if (part > 0 && (!ends || part >= ends.length)) return div();
    const strong = line.kind === "+" ? t.insertWord : t.removeWord;
    let pieces = doc.styles.get(lineKey(line));
    const start = ends?.[part - 1] ?? 0, end = ends?.[part] ?? line.text.length;
    if (!pieces) return div().flex_none().whitespace_nowrap().child(hard(line.text.slice(start, end)) || " ");
    if (ends) pieces = wrap.clipPieces(pieces, start, end);
    return h_flex().flex_none().children(pieces.map((p) => div().flex_none().whitespace_nowrap()
      .when(Boolean(p.tone), (e) => e.text_color(t.syntax[p.tone]))
      .when(p.marked, (e) => e.bg(strong).rounded(2)).child(hard(p.text))));
  }

  gap(doc, row, t) {
    const hide = row.action === "hide", remaining = row.count - row.showing;
    const count = hide ? row.showing : Math.min(remaining, GAP_LINES);
    const words = `${count}${!hide && count < remaining ? ` of ${remaining}` : ""} unchanged line${count === 1 ? "" : "s"}`;
    const reading = !hide && this.gapBusy?.doc === doc && this.gapBusy.hunk === row.hunk;
    return h_flex().w_full().h(ROW).flex_none().px(10).gap(5).items_center().bg(t.surface)
      .font_family(".SystemUIFont").text_size(11).text_color(doc.oldBlob ? t.accent : t.dim)
      .when(Boolean(doc.oldBlob), (e) => e.cursor_pointer())
      .child(div().flex_none().child(hide ? "▴" : "▾"))
      .child(div().min_w(0).truncate().child(doc.oldBlob ? (reading ? "Reading context…" : `${hide ? "Hide" : "Show"} ${words}`) : words));
  }

  hunk(doc, row, t) {
    const active = doc.edits.unified[doc.active]?.hunk === row.hunk;
    return h_flex().w_full().h(ROW).flex_none().px(10).gap(8).items_center().bg(active ? t.accent + "10" : t.surface)
      .text_size(11).cursor_pointer()
      .child(div().flex_none().text_color(active ? t.accent : t.dim).child(`@@ −${row.old}  +${row.next} @@`))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(hard(row.note || "")));
  }

  tint(kind, t) { return kind === "+" ? t.insertLine : kind === "-" ? t.removeLine : null; }

  number(n, t, kind, active) {
    const c = kind === "+" ? t.added : kind === "-" ? t.deleted : null;
    return h_flex().w(NUMBER).h_full().flex_none().items_center()
      .child(div().w(active ? 3 : 2).h_full().flex_none().when(Boolean(c), e => e.bg(active ? t.accent : c)))
      .child(div().flex_1().pr(9).text_right().text_size(Math.max(10, SIZE - 1.5)).text_color(c || t.dim).child(n == null ? "" : String(n)));
  }

  unifiedRow(doc, row, t, part, ends, active) {
    if (row.kind === "gap") return this.gap(doc, row, t);
    if (row.kind === "hunk") return this.hunk(doc, row, t);
    const bg = this.tint(row.kind, t);
    return h_flex().w_full().h(ROW).flex_none().items_center().when(Boolean(bg), (e) => e.bg(bg))
      .child(this.number(part ? null : row.old, t, row.kind === "-" ? "-" : null, active)).child(this.number(part ? null : row.next, t, row.kind === "+" ? "+" : null, active))
      .child(div().w(SIGN).flex_none().text_color(row.kind === "+" ? t.added : row.kind === "-" ? t.deleted : t.dim).child(part || row.kind === " " ? "" : row.kind === "-" ? "−" : "+"))
      .child(this.text(doc, row, t, part, ends));
  }

  splitRow(doc, row, t, part, ends, split, active) {
    if (row.kind === "gap") return this.gap(doc, row, t);
    if (row.kind === "hunk") return this.hunk(doc, row, t);
    const half = (side, cuts, width) => {
      const el = h_flex().w(width).flex_none().min_w(0).h_full().overflow_hidden().items_center();
      if (!side) {
        const hatch = PathBuilder.stroke(1);
        for (let x = 0; x < width + ROW; x += 8) hatch.move_to(x, 0).line_to(x - ROW, ROW);
        return el.bg(t.surface).child(globalThis.window.paint_path(hatch.build(), t.border).size_full());
      }
      const bg = this.tint(side.kind, t);
      const text = this.text(doc, side, t, part, cuts);
      // Every visible code cell has the same scroll range, even on a short line.
      // Keep the number outside the viewport. The zero-width child marks the start for a new file.
      const code = split.overflow ? h_flex().flex_1().min_w(0).h_full().items_center().overflow_scroll().track_scroll(this.splitScroll)
        .child(div().w(0).flex_none()).child(text.w(width - NUMBER + split.overflow).flex_none()) : text;
      return el.when(Boolean(bg), (e) => e.bg(bg)).child(this.number(part ? null : side.n, t, side.kind, active)).child(code);
    };
    return h_flex().w_full().h(ROW).flex_none()
      .child(half(row.left, ends?.[0], split.left))
      .child(div().w(DIVIDER).h_full().flex_none().bg(t.border))
      .child(half(row.right, ends?.[1], split.right));
  }

  // Keep the logical row at the top when reflow changes its visual index.
  reflow(rows, plan) {
    const drawn = this.drawn;
    const goal = this.scrollGoal;
    if (goal?.doc === this.doc && (!goal.rows || goal.rows === rows)) {
      this.scrollGoal = null;
      this.scroll.scroll_to_item(plan?.starts[goal.index] ?? goal.index, "top");
      return;
    }
    if (drawn?.rows !== rows || drawn.plan === plan) return;
    const top = Math.floor(this.scroll.offset().y / drawn.height);
    const index = drawn.plan ? wrap.logicalRow(drawn.plan.starts, top) : top;
    this.scroll.scroll_to_item(plan?.starts[index] ?? index, "top");
  }

  wrapPlan(rows, side, cx, split = side && this.splitLayout()) {
    if (!this.wrap || !this.size) return null;
    const fitColumns = width => Math.max(2, Math.floor((width - 10) / CHAR));
    const columns = fitColumns(side ? split.left - NUMBER : this.diffWidth() - RULER - NUMBER * 2 - SIGN);
    const rightColumns = side ? fitColumns(split.right - NUMBER) : columns;
    const matches = (entry) => entry?.rows === rows && entry.columns === columns && entry.rightColumns === rightColumns;
    if (matches(this.wrapReady)) {
      this.wrapJob = null;
      return this.wrapReady.plan;
    }
    // A short patch should fit from the very first frame, even if the host
    // suspends background tasks when its window isn't the foreground app.
    if (rows.length <= 240 && rows.length * this.doc.widest <= 80000) {
      const plan = { starts: [0], ends: [] };
      for (const row of rows) wrap.appendRow(plan, row, side, columns, rightColumns);
      this.wrapJob = null;
      this.wrapReady = { rows, columns, rightColumns, plan };
      this.reflow(rows, plan);
      return plan;
    }
    // Large files keep their current row mapping during a drag. Rebuild it
    // once at the final widths instead of starting a job per pointer move.
    if (side && this.splitDrag) this.wrapJob = null;
    else if (!matches(this.wrapJob) && !checking()) {
      const doc = this.doc, job = this.wrapJob = { rows, columns, rightColumns };
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        if (this.wrapJob !== job || this.doc !== doc) return;
        const plan = { starts: [0], ends: [] };
        let since = Date.now();
        for (let i = 0; i < rows.length; i++) {
          wrap.appendRow(plan, rows[i], side, columns, rightColumns);
          if (i % 64 === 63 && Date.now() - since >= 12) {
            await cx.sleep(0);
            if (this.wrapJob !== job) return;
            since = Date.now();
          }
        }
        if (this.wrapJob !== job || this.doc !== doc) return;
        this.wrapReady = { ...job, plan };
        this.wrapJob = null;
        if (this.wrap) this.reflow(rows, plan);
        cx.notify();
      });
    }
    return this.wrapReady?.rows === rows ? this.wrapReady.plan : null;
  }

  slider(t, pictures, roomWidth, roomHeight) {
    const [before, after] = pictures;
    const naturalWidth = Math.max(before.width, after.width), naturalHeight = Math.max(before.height, after.height);
    const scale = Math.min(1, roomWidth / naturalWidth, roomHeight / naturalHeight);
    const width = naturalWidth * scale, height = naturalHeight * scale;
    const cut = width * (this.reveal ?? 0.5);
    // Both layers occupy the full canvas. Only the mask changes as the divider moves.
    const layer = p => div().absolute().left(0).top(0).w(width).h(height).bg(t.background)
      .flex().items_center().justify_center().child(image(p.asset).w(p.width * scale).h(p.height * scale));
    const move = (e, cx) => {
      if (!e.local_position || !e.bounds?.width) return;
      this.reveal = Math.max(0, Math.min(1, e.local_position.x / e.bounds.width));
      cx.notify();
    };
    return v_flex().size_full().items_center().justify_center().gap(6)
      .child(h_flex().w(width).justify_between().text_size(11).text_color(t.muted)
        .children(pictures.map(p => div().truncate().child(`${p.label} · ${p.width} × ${p.height}`))))
      .child(div().id("gd-image-slider").relative().flex_none().w(width).h(height).overflow_hidden().cursor_col_resize()
        .child(layer(after))
        .child(div().absolute().left(0).top(0).w(cut).h(height).overflow_hidden().child(layer(before)))
        .child(div().absolute().top(0).bottom(0).left(Math.min(cut, Math.max(0, width - 2))).w(2).bg(t.foreground))
        .child(div().absolute().left(Math.max(0, Math.min(width - 26, cut - 13))).top(Math.max(0, height / 2 - 11))
          .w(26).h(22).rounded(6).bg(t.foreground).text_color(t.background).flex().items_center().justify_center().child("↔"))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.dragImage = this.cur;
          move(e, cx);
        })
        .on_window_mouse_move((e, cx) => {
          if (!this.dragImage || this.dragImage !== this.cur) return;
          if (e.pressed_button === "left") move(e, cx);
          else this.dragImage = null;
        })
        .on_window_mouse_up("left", () => { this.dragImage = null; }));
  }

  table(t, cx) {
    const doc = this.doc, f = this.file();
    const mode = doc && this.layout(), side = mode === "split";
    const split = side && (!doc.pictures || doc.pictures.length === 2) && this.splitLayout();
    // A new file or a change of viewport can remove the grip before mouse-up.
    if (this.splitDrag && (this.splitDrag.doc !== doc || this.splitDrag.width !== split?.width)) this.splitDrag = null;
    const say = (text) => div().p(16).text_color(t.dim).child(text);
    if (!doc) return say(this.error ?? (!this.req ? "Choose Open Diff or Git Graph below Files or Changes" : this.cur || !this.loaded ? "Reading…"
      : this.req.source.kind === "history" ? "No commit changed this file: Git doesn't have it yet, or it is not in this repository" : "Nothing changed here"));
    if (doc.note) return say(doc.note);
    if (doc.pictures) {
      const available = this.diffWidth();
      const availableHeight = (this.size ? this.height() : 400) - TOOLBAR - (this.reviewKey ? 80 : 30);
      if (mode === "slider") return this.slider(t, doc.pictures, Math.max(1, available - 24), Math.max(1, availableHeight - 36));
      const height = Math.max(1, availableHeight / (split ? 1 : doc.pictures.length) - 36);
      const picture = (p, paneWidth) => {
        const width = Math.max(1, paneWidth - 24);
        const scale = Math.min(1, width / p.width, height / p.height);
        return v_flex().min_w(0).min_h(0).overflow_hidden().items_center().justify_center().gap(6)
          .when(split, e => e.w(paneWidth).flex_none().p(8)).when(!split, e => e.flex_1())
          .child(div().max_w_full().truncate().text_size(11).text_color(t.muted).child(p.error ? p.label : `${p.label} · ${p.width} × ${p.height}`))
          .child(p.error ? say(p.error) : image(p.asset).w(Math.max(1, p.width * scale)).h(Math.max(1, p.height * scale)));
      };
      if (!split) return v_flex().size_full().p(8).gap(8).children(doc.pictures.map(p => picture(p, available)));
      return h_flex().size_full().relative().items_stretch()
        .child(picture(doc.pictures[0], split.left))
        .child(div().w(DIVIDER).flex_none().bg(t.border))
        .child(picture(doc.pictures[1], split.right))
        .when(split.width > split.min * 2, e => e.child(this.splitHandle(t, split)));
    }
    if (doc.binary) return say("A binary file: there are no lines to compare");
    const rows = side ? doc.split : doc.unified;
    if (!rows.length && doc.hiddenWhitespace?.size) return h_flex().p(16).gap(8).items_center().text_color(t.dim)
      .child("Only whitespace changed.")
      .child(this.button(t, "gd-show-all", null, "Show all changes", "ignore-whitespace", { label: "Show all changes" }));
    if (!rows.length) return say(f?.mark === "D" ? "The file was deleted, and it was empty" : f?.from ? `Renamed from ${f.from}, with no line changed` : "No lines changed (only the file's mode, or it is empty)");
    const plan = this.wrapPlan(rows, side, cx, split);
    this.drawn = { rows, plan, height: ROW };
    const index = (i) => plan ? wrap.logicalRow(plan.starts, i) : i;
    const count = plan?.starts[rows.length] ?? rows.length;
    const current = this.changes()[doc.active];
    const lines = v_virtual_list("gd-rows", count, ROW, (i) => `${index(i)}:${i}`, (range) => {
      const out = [];
      for (let i = range.start; i < range.end; i++) {
        const n = index(i), part = plan ? i - plan.starts[n] : 0, ends = plan?.ends[n];
        const active = current && n >= current.start && n <= current.end;
        out.push(side ? this.splitRow(doc, rows[n], t, part, ends, split, active)
          : this.unifiedRow(doc, rows[n], t, part, ends?.[0], active));
      }
      return out;
    }).track_scroll(this.scroll).size_full()
      .on_item_click((key, cx) => {
        if (doc !== this.doc || rows !== doc[this.layout()]) return;
        const index = parseInt(key, 10), row = rows[index];
        this.handle.focus();
        if (row?.kind === "gap") this.expand(doc, row, cx);
        else {
          const active = this.changes().findIndex(e => row?.kind === "hunk"
            ? e.hunk === row.hunk : e.start <= index && index <= e.end);
          if (active >= 0) doc.active = active;
          if (row?.kind !== "hunk") this.noteLine(row, side);
          cx.notify();
        }
      });
    const body = div().absolute().inset_0().right(RULER)
      .child(div().absolute().inset_0().child(side || this.wrap ? lines : div().id("gd-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(NUMBER * 2 + SIGN + (doc.widest + 2) * CHAR).h_full().child(lines))))
      .child(Scrollbar.vertical("gd-rows").viewport_from_layout().absolute().inset_0())
      .when(split && split.width > split.min * 2, e => e.child(this.splitHandle(t, split)))
      .when(doc.cut, (e) => e.child(div().absolute().bottom(8).right(16).px(8).py(3).rounded(6).bg(t.raised).text_size(11).text_color(t.muted).child(`Only the first ${diff.MOST} lines are shown`)));
    return v_flex().size_full()
      .child(div().flex_1().relative().min_h(0).font_family(t.mono).text_size(SIZE)
        .child(body).child(this.overview(t, doc, plan, count).absolute().top(0).right(0)))
      .when(split && split.overflow, (e) => e.child(h_flex().id("gd-split-x").w_full().h(12).flex_none()
        .overflow_x_scrollbar().mode("always").track_scroll(this.splitScroll)
        .child(div().w(0).flex_none()).child(div().w(this.diffWidth() + split.overflow).h(1).flex_none())));
  }

  refreshFromPanel(update, cx) {
    // A graph can be the first view opened or show a different checkout from
    // the saved diff. Only refresh the repository that is currently displayed.
    const graph = this.graphOpen ? this.graph : null;
    const target = graph ? graph.repo : this.req;
    if (!update || !target || update.at === this.lastIndex || update.root !== target.root
      || (update.on ?? null) !== (target.on ?? null)) return;
    this.lastIndex = update.at;
    if (!graph) {
      this.stale = true;
      if (this.workChanges) this.workChanges.dirty = true;
      return;
    }
    cx.spawn(async cx => {
      await cx.sleep(0);
      if (this.graphOpen && this.graph === graph) graph.refresh(cx);
    });
  }

  render(cx) {
    if (this.part) return this.part.render(cx);
    if (this.picker) return this.picker.render(cx);
    if (this.notes) return this.notes.render(cx);
    this.reviewState = this.reviewKey ? shared(this.reviewKey) : null;
    fit();
    this.title(cx);
    for (const [name, value] of Object.entries(this.pending)) localStorage.setItem(name, value);
    this.pending = {};
    this.requests(cx);
    this.filePicked(cx);
    this.arrived(cx);
    this.refreshFromPanel(shared("loopy-git.status"), cx);
    this.refreshChanges(cx);
    const kind = this.req?.source?.kind;
    this.sharedList = !this.graphOpen && (kind === "work" || kind === "commit")
      && hasSidebarList(layout(), shared(SIDEBAR_LIST), this.req, settings()?.wsl);
    const t = reviewColors(theme());
    t.mono = settings()?.font_family ?? "JetBrains Mono";
    const root = v_flex().id("git-diff").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(12.5)
      .track_focus(this.handle)
      .on_size_change((size, cx) => { this.size = size; cx.notify(); })
      // The mouse's side buttons: back to the file before, forward to the next one.
      .on_mouse_down("back", (_e, cx) => { this.command("prev", cx); cx.notify(); })
      .on_mouse_down("forward", (_e, cx) => { this.command("next", cx); cx.notify(); })
      .on_key_down((e, cx) => {
        const m = e.modifiers ?? {};
        if (m.control || m.alt || m.platform) return;
        const name = this.graphOpen
          ? { j: "next", down: "next", k: "prev", up: "prev", f: "files", enter: "open", r: "refresh", g: "graph", escape: "back", b: "back" }[e.key]
          : { j: "next", down: "next", k: "prev", up: "prev", v: "viewed", s: "mode", w: "whole", o: "edit", f: "files", h: "history", b: "back", g: "graph", f7: m.shift ? "prev-change" : "next-change" }[e.key];
        if (!name) return;
        this.command(name, cx);
        cx.stop_propagation();
        cx.notify();
      });
    if (this.graphOpen) return root.child(this.graph.render(t, this));
    return root.child(this.head(t))
      .when(Boolean(this.reviewKey), (e) => e.child(this.reviewBar(t)))
      .child(h_flex().flex_1().min_h(0).items_stretch()
        .when(this.listShown(), (e) => e.child(this.hist ? this.timeline(t) : this.list(t)))
        .child(v_flex().flex_1().min_w(0).min_h(0)
          .when(Boolean(this.actionError), (e) => e.child(h_flex().flex_none().px(10).py(5).gap(6).items_center().bg(t.surface)
            .child(div().flex_1().min_w(0).text_size(11).text_color(t.ansi1).child(this.actionError))
            .child(div().id("gd-dismiss-error").cursor_pointer().text_color(t.muted).tooltip("Dismiss")
              .on_click((_e, cx) => { this.actionError = null; cx.notify(); }).child("×"))))
          .child(div().flex_1().min_h(0).child(this.table(t, cx)))));
  }
}
