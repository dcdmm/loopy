// The Git panel: the history of the repository the focused pane is in, as a graph, with its
// branches, remotes, tags and stashes, and what is not committed yet. A click on a file shows
// its diff in the tab's `git-diff` pane, beside the terminals.
//
//   refresh()   reads the repository (status, refs, stashes), and the log again only when
//               something in it moved (`stamp`)
//   graph()     the list of commits; cell() draws one row's lines; near its end (nearEnd())
//               the next page of the log is read by itself (loadMore())
//   refs()      the other view: branches, stashes, remotes and tags in sections (refs.js
//               orders, filters and caps them), with a filter above and buttons on a row
//   detail()    what is selected: the uncommitted files, a commit's, a stash's, or what
//               two commits differ by (compare(), pair(), compared())
//   act()       runs a request (ops.js) and says what went wrong
//   show()      asks the tab's diff pane for a file; edit() asks its editor
//
// The tab strip can preload one local preview while the panel is hidden.
// Only the live panel runs actions, through ops.js.

import { div, svg, image, PathBuilder } from "gpui-kit";
import { fileIcon, followFileIcons, isLight } from "./file-icons.js";
import { fileLabel, lineCounts } from "./file-row.js";
import { CommitCards } from "./commit-card.js";
import * as commitDiff from "./commit-diff.js";
import { groups, progress, worktrees, selectFiles, byFolder } from "./workflow.js";
import { confirm, promptFor } from "./git-dialog.js";
import { NAV, SIDEBAR_LIST, navigate } from "./navigation.js";
import { v_flex, h_flex, TextareaState, Textarea, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, props, openOverlay, nextCommand, run, shared, setShared, layout, checking, window as app } from "herdr";
import Menu, { any, height } from "./menu.js";
import Naming from "./naming.js";
import BranchPicker, { missingUpstreamBadge } from "./review-base.js";
import Confirm from "./confirm.js";
import Failure from "./failure.js";
import * as ops from "./ops.js";
import * as hub from "./hub.js";
import * as git from "./git.js";
import * as write from "./write.js";
import * as checkout from "./checkout.js";
import { sections, isFolded } from "./refs.js";
import { layout as lanes, TOP, MID } from "./lanes.js";
import { WorkingTreeChanges } from "./working-tree.js";

const MOD = "git-diff";
// The diff pane and the editor: what they read in shared state.
const DIFF = "git-diff", EDITOR = "file-editor";
const ICON = (name) => `mods/${MOD}/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;

// The graph: a row's height, a column's width, the room left of the first column, and the
// most columns drawn (a wider history is drawn with its last columns on top of each other).
const ROW = 26, LANE = 12, PAD = 13, LANES = 9;
const ACTION_WIDTH = 22;
const countWidth = list => String(list.length).length * 8;
const FONT = { body: 14, label: 13, meta: 12 };
// In a row: the circle with the author's initials, and the least room the date has.
const AVATAR = 22, AGO = 32;
// About the room a Refs row's buttons take: one with a word on it, and the menu's.
const ACTS = 106;
// The key of the row for what is not committed yet.
const WORK = "WORK";
const MOST = 10000;
// The lower half's height, as a share of the panel's (`split`, dragged on the line above it,
// kept; null: SPLIT). Neither half is ever shorter than SPLIT_LEAST.
const SPLIT = 0.42, SPLIT_LEAST = 120;
// How often the timer looks (it does nothing unless something is due), and when a look is due
// with no word from the folder watch: on this machine, and on another, which has no watch.
const TICK = 1500, HERE_EVERY = 15000, THERE_EVERY = 8000;
// GitHub is asked this often, and this often while a workflow runs. A repository that is not
// there is asked about again after a while: a remote may have been added.
const HUB_EVERY = 60000, HUB_RUNNING = 15000, HUB_AGAIN = 600000;
const NOTE_FOR = 5000;
// How deep repositories are looked for under the pane's folder, and how long what was found is
// believed. The depth is that of the `.git` inside one, so 6 finds a repository five folders
// down. A WordPress theme is four down (wordpress/wp-content/themes/<name>): at 4 a project
// folder that is no repository itself, with its only ones there, showed none.
const DIRECT = 2, DEPTH = 6, SURVEY_EVERY = 300000;
// With several repositories, how each one stands (branch, changes, ahead, behind) is read this
// often, and not sooner than ten times as long as the last round took; for the first PEEK_MOST
// of them in one request. Up to STRIP_MOST are shown as a strip under the header.
const PEEK_EVERY = 30000, PEEK_MOST = 12, STRIP_MOST = 6;
// No request runs longer than this (ops.js waits two minutes for the network). One still
// marked as running after it was cut off (the mod was reloaded under it), and is let go.
const BUSY_MOST = 135000;

const short = (sha) => sha.slice(0, 7);
const base = path => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
// Each status read replaces the file arrays. Reuse the counts across the
// header, repository strip and graph instead of scanning on every hover.
const statusCounts = new WeakMap();
function fileCounts(st) {
  const cached = statusCounts.get(st), { staged, unstaged } = st;
  const total = staged.length + unstaged.length;
  if (cached?.staged === staged && cached.unstaged === unstaged && cached.total === total) return cached;
  const paths = new Set();
  for (const f of staged) paths.add(f.path);
  let conflict = false;
  for (const f of unstaged) {
    paths.add(f.path);
    if (f.mark === "!") conflict = true;
  }
  const result = { staged, unstaged, total, conflict, changes: paths.size };
  statusCounts.set(st, result);
  return result;
}
const stands = (st) => ({ branch: st.branch, changes: fileCounts(st).changes, ahead: st.ahead, behind: st.behind });
const markColor = (t, mark) => (mark === "A" || mark === "U" ? t.ansi2 : mark === "D" || mark === "!" ? t.ansi1 : t.blocked);

function selectedRow(el, t) {
  return el.relative().bg(t.list_selection ?? t.selected)
    .child(div().absolute().left(0).top(2).bottom(2).w(2).rounded(1).bg(t.accent));
}
const checkColor = (t, state) => (state === "fail" ? t.ansi1 : state === "running" ? t.blocked : t.ansi2);
const branchPill = (p) => p.kind === "head" || p.kind === "remote";

// A mod pane (the diff, the editor) is in no folder: while one has the focus, the panel goes
// on showing the repository of the terminal that had it before, in that tab. With nothing
// held (a reload of the mod empties `held`, and a tab can come back with its mod pane
// focused) it is the tab's first terminal's, else the space's first terminal's. The space's
// `folder` is the last resort: it is where the space was made, often another project.
const held = new Map();
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  if (pane?.mod && held.has(pane.tab)) return held.get(pane.tab);
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const at = { cwd: pane?.cwd || f?.cwd || terminalFolder(space, pane?.tab ?? f?.tab) || space?.folder, on };
  if (pane && !pane.mod) held.set(pane.tab, at);
  return at;
}
function terminalFolder(space, tab) {
  const all = panes().filter((p) => p.terminal && p.cwd), tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  return (all.find((p) => p.tab === tab) ?? all.find((p) => tabs.has(p.tab)))?.cwd ?? null;
}

// Whether a copy of this mod in the layout is on screen: no block around it hidden, and every
// stack around it showing its way. A copy in a window can't be told from that one: it is
// on screen as long as it is open (`shows()`).
function visible(tree = layout()) {
  const walk = (node, shown) => {
    if (!node || typeof node !== "object") return null;
    const here = shown && !node.hidden;
    if (node.content?.mod === MOD && node.content.props?.scm) return here;
    let found = null;
    for (const child of node.children ?? []) {
      const r = walk(child, here && (node.type !== "stack" || node.active === child.id));
      if (r) return true;
      if (r === false) found = false;
    }
    return found;
  };
  return walk(tree, true) !== false;
}

// Tabs and Source Control share module memory. Keep a few display rows and
// the first history page, never live controls, drafts, or file contents.
const previews = new Map();
const previewKey = (wsl, on, dir) => JSON.stringify([wsl ?? null, on ?? null, dir]);
function recent(key) {
  const entry = previews.get(key);
  if (entry && Date.now() - entry.time < SURVEY_EVERY) return entry;
  previews.delete(key);
}

function cachePreview(key, data) {
  previews.delete(key);
  previews.set(key, { time: Date.now(), ...data });
  if (previews.size > 8) previews.delete(previews.keys().next().value);
}

function summary(root, st) {
  return { root, oid: st.oid, ...stands(st), files: [...st.staged.slice(0, 20), ...st.unstaged.slice(0, 20)].slice(0, 20) };
}

// The tab strip is already mounted before the Git panel's first appearance.
// Only a stable local folder gets one idle read. No timer poll or remote work.
export function warmProject(tabs, cx, tree, win) {
  const target = win?.active !== false && win?.visible !== false && !visible(tree) ? location() : null;
  const cwd = target?.on ? null : target?.cwd;
  if (tabs.warmFolder === cwd) return;
  tabs.warmFolder = cwd;
  tabs.warmTimer?.cancel();
  tabs.warmTimer = null;
  if (!cwd || /^(?:[\\/]{2}|[a-z]:[\\/]?$|\/$)/i.test(cwd)) return;
  const key = previewKey(settings()?.wsl, null, cwd);
  if (recent(key)) return;
  tabs.warmTimer = cx.timer.after(650, cx => {
    tabs.warmTimer = null;
    const current = location();
    if (current.cwd !== cwd || current.on || app()?.active === false || visible() || recent(key)) return;
    cx.spawn(async () => {
      try {
        const { at, status, inside } = await ops.inspect(cwd, null, DIRECT, "preview");
        if (tabs.warmFolder !== cwd || recent(key)) return;
        if (at) cachePreview(key, summary(at.root, git.parseStatus(status)));
        else if (inside.length) cachePreview(key, { inside });
      } catch { /* the foreground read handles errors */ }
    });
  });
}

// Whether this mod's block in the layout is inside the `sheet`, where Herdr 0.1.19 draws its own
// Changes bare (`props: { bare: true }`). This one takes no new props: views with the same props
// share `localStorage`, and the commit drafts are kept there. One walk a draw, from `render()`.
function inSheet() {
  const walk = (node, inside) => {
    if (!node || typeof node !== "object") return null;
    const here = inside || node.id === "sheet";
    if (node.content?.mod === MOD && node.content.props?.scm) return here;
    for (const child of node.children ?? []) {
      const found = walk(child, here);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(layout(), false) === true;
}

export default class GitPanel {
  init(_props, cx) {
    // Opened by itself as a popup or a dialog: the menu, the name prompt, the question.
    const p = props();
    const Other = p?.reviewBase || p?.branchPicker ? BranchPicker : p?.failure ? Failure : p?.menu ? Menu : p?.naming ? Naming : p?.confirm ? Confirm : null;
    if (Other) {
      this.other = new Other();
      this.other.init(cx);
      return;
    }
    // Props { root, on } pin the folder shown, whatever has the focus: for a test window. Read
    // here and kept: after an `await`, `props()` and `localStorage` may answer for another
    // copy, the one that drew last.
    this.pin = typeof p?.root === "string" ? { cwd: p.root, on: p.on ?? null } : null;
    this.pending = {};
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.changedScroll = VirtualListScrollHandle.new();
    this.workScroll = VirtualListScrollHandle.new();
    this.compactScroll = VirtualListScrollHandle.new();
    this.tasks = [];
    this.cost = 0;
    this.paths = new Map();
    const view = p?.view ?? localStorage.getItem("view");
    this.view = ["refs", "graph"].includes(view) ? view : "work";
    this.collapsed = new Set();
    this.folders = localStorage.getItem("folders") === "true";
    try { this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}") ?? {}; } catch { this.folded = {}; }
    // Which repository is shown for a folder, when it is not the one the folder is in:
    // { folder's key: top folder }. And who writes commit messages.
    try { this.choice = JSON.parse(localStorage.getItem("choice") ?? "{}") ?? {}; } catch { this.choice = {}; }
    this.writer = localStorage.getItem("writer");
    const split = Number(localStorage.getItem("split"));
    this.split = split > 0 && split < 1 ? split : null;
    this.surveys = new Map();
    this.wsl = settings()?.wsl ?? null;
    this.restoreStrip(localStorage.getItem("repositoryStrip"));
    this.bad = new Set();
    this.drafts = new Map();
    this.writers = new Map();
    try {
      for (const [key, text] of Object.entries(JSON.parse(localStorage.getItem("commitDrafts") ?? "{}"))) {
        if (typeof text === "string" && text) this.drafts.set(key, { text, revision: 0 });
      }
    } catch {}
    this.message = "";
    this.input = TextareaState.new({ placeholder: "Commit message" });
    this.input.set_auto_grow(p?.bare ? 1 : 2, 6);
    this.input.on("change", (_e, cx) => {
      if (!this.draftKey) return;
      this.setDraft(this.draftKey, this.input.value());
      cx.notify();
    });
    // Enter is a new line: a message has a body. Cmd+Enter commits.
    this.input.on("submit", (e, cx) => { if (e?.secondary) this.commit(cx); });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    // The Refs view's filter. `filter` and `hot` (a row's id, drawn as under the pointer) are
    // for a test window and the pictures, as `view` is: neither can be typed or hovered there.
    this.fileFilter = InputState.new({ placeholder: "Filter by filename or path" });
    this.fileFilter.on("change", (_e, cx) => { this.selection = null; cx.notify(); });
    this.find = InputState.new({ placeholder: "Filter branches, tags and stashes" });
    // "Show all" was said of the list as it was: another filter starts cut again.
    this.find.on("change", (_e, cx) => { this.query = this.find.value(); this.all = {}; cx.notify(); });
    this.find.on("focus", (_e, cx) => { this.finding = true; cx.notify(); });
    this.find.on("blur", (_e, cx) => { this.finding = false; cx.notify(); });
    this.given = typeof p?.filter === "string" ? p.filter : "";
    this.filter(this.given);
    this.reset();
    if (typeof p?.hot === "string") this.hot = p.hot;
    if (checking()) return;
    this.workChanges = new WorkingTreeChanges();
    this.workChanges.listen(cx, cx => this.refreshChanges(cx));
    followFileIcons(this, cx);
    this.checkWriters(cx);
    cx.timer.every(TICK, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (this.pin) continue;
        if (c === "focus" && this.shows()) this.handle.focus();
        else if (navigate(c)) cx.notify();
      }
    });
  }

  command({ name, commit }, cx) {
    if (name === "source-control" || name === "open-refs") {
      this.setView(name === "open-refs" ? "refs" : "work", cx);
      this.handle.focus();
      return;
    }
    if (name === "refresh") { this.checkWriters(cx); this.rescan(cx); return; }
    if (!this.root || this.key() !== this.context) return;
    if (name === "open-diff" || name === "open-graph") return this.review(name === "open-graph" ? "graph" : "work");
    if (name === "commit-menu") {
      if (!git.oid(commit?.sha) || commit.root !== this.root || (commit.on ?? null) !== this.on)
        return this.say("Select the graph’s repository in Source Control first.");
      const { sha, subject, branches, selected, selectedOlder } = commit;
      return this.menu({ kind: "commit", sha, subject, branches, selectedOlder,
        selected: git.oid(selected) ? selected : null, run: this.hub?.runs?.[sha] });
    }
    if (name === "sync" || (name === "push" && this.pushTarget()?.track)) this.sync(cx);
    else if (name === "stage-all" || name === "unstage-all") {
      const all = name === "stage-all", text = all ? "Stage All Changes" : "Unstage All Changes";
      confirm(text + "?", this.root + (all ? " · Includes untracked files." : " · Keeps working files."), text,
        { op: all ? "stage" : "unstage", root: this.root, on: this.on, expect: this.expected() });
    }
    else if (name === "fetch") this.ask({ op: "fetch" }, cx);
    else if (name === "pull") this.pull(cx);
    else if (name === "push") this.push(cx);
    else if (name === "write") { this.setView("work", cx); this.generate(cx); }
    else if (name === "branches") this.branches();
  }

  close() {
    this.cards?.cancel();
    this.changedScroll?.release();
    this.workWheel?.cancel();
    this.workScroll?.release();
    this.compactScroll?.release();
    this.workChanges?.close();
    for (const watcher of this.watches ?? []) watcher?.cancel?.();
    if (this.pending?.commitDrafts !== undefined) localStorage.setItem("commitDrafts", this.pending.commitDrafts);
  }

  where() { return this.pin ?? location(); }

  // Whether this copy is on screen. One pinned to a folder is a test window, which is not in
  // the layout: without this it read only while the layout's own panel was shown.
  shows() { return Boolean(this.pin) || visible(); }

  // The folder the pane is in, and the repository chosen for it when one was.
  folder() { return JSON.stringify(this.where()); }

  key() { const at = this.folder(); return `${at}|${this.choice[at] ?? ""}`; }

  // Something to remember, written at the next draw (see `pin` in init for why not here).
  remember(name, value) { this.pending[name] = value; }

  get writing() { return this.writers.get(this.draftKey); }

  showDraft(key) {
    this.draftKey = key;
    const text = this.drafts.get(key)?.text ?? "";
    if (text !== this.input.value()) this.input.set_value(text);
    this.message = text;
  }

  setDraft(key, text) {
    const draft = this.drafts.get(key) ?? { text: "", revision: 0 };
    if (text !== draft.text) {
      draft.text = text;
      draft.revision++;
      this.drafts.set(key, draft);
      const saved = {};
      for (const [id, entry] of this.drafts) if (entry.text) saved[id] = entry.text;
      this.remember("commitDrafts", JSON.stringify(saved));
    }
    if (key === this.draftKey) this.showDraft(key);
  }

  useGenerated() {
    const draft = this.drafts.get(this.draftKey);
    if (!draft?.suggestion) return;
    const text = draft.suggestion;
    delete draft.suggestion;
    this.setDraft(this.draftKey, text);
  }

  // Nothing is known about the repository shown: another one is, or none.
  reset() {
    this.cards?.cancel();
    this.cards = null;
    this.worktrees = [];
    this.remoteTools = false;
    this.filtering = false;
    this.github = false;
    this.detailTotals = null;
    this.workIndex = this.workPress = null;
    this.workScroll?.scroll_to_item(0);
    this.compactScroll?.scroll_to_item(0);
    this.selection = null;
    this.foldedFolders = new Set();
    this.context = null; this.root = null; this.on = null; this.common = null; this.state = null;
    this.status = git.parseStatus(""); this.heads = []; this.remotes = []; this.tags = []; this.stashes = []; this.remoteNames = [];
    // The branches whose commits are all in HEAD.
    this.merged = new Map();
    this.stats = { staged: {}, unstaged: {} };
    this.commits = []; this.rows = []; this.width = 1; this.index = new Map(); this.pills = new Map();
    this.preview = null; this.snapshotKey = null;
    this.page = null; this.more = false; this.stamp = null; this.graphError = null;
    this.graphRequest = null; this.mergeRequest = null; this.statsRequest = null;
    this.mergedStamp = null; this.statsReady = false; this.target = null;
    this.sel = null; this.details = new Map(); this.offer = null; this.wanted = null;
    this.job = null;
    this.noRepository = false; this.error = null; this.note = null; this.busy = null; this.stale = true; this.last = 0;
    this.turn = (this.turn ?? 0) + 1;
    this.hub = null; this.hubAt = 0; this.hubRoot = null;
    for (const w of this.watches ?? []) w?.cancel?.();
    this.watches = []; this.watching = null;
  }

  // A task begun while the panel is drawn. Its first step would run inside the draw itself,
  // where asking for another draw is refused, and that ends the task: so it waits one step.
  // A sleep, not `await null`: that continuation waits in the job queue every mod shares and
  // can run under another mod, which would then own what it makes. A sleep resumes as this one.
  // Not in a check: it ends before the sleep does, and would warn of a stranded task.
  after(cx, body) {
    if (checking()) return;
    cx.spawn(async (cx) => { await cx.sleep(0); await body(cx); });
  }

  refreshChanges(cx, index) {
    const indexed = index && index.at !== this.indexChange && index.root === this.root && (index.on ?? null) === this.on;
    if (indexed) this.indexChange = index.at;
    if (!this.workChanges?.pending(this, indexed || this.away)) return false;
    const context = this.context;
    this.workChanges.schedule(cx,
      () => !this.loading && !this.busy && this.shows() && this.context === context && this.key() === context,
      cx => this.refresh(cx));
    return true;
  }

  tick(cx) {
    const now = Date.now();
    if (this.busy && now - this.busyAt > BUSY_MOST) { this.busy = null; cx.notify(); }
    for (const [key, job] of this.writers) {
      if (now - job.at > BUSY_MOST * 1.5) { this.writers.delete(key); cx.notify(); }
    }
    // While Herdr is not the active app nothing is read or asked of GitHub: a watch only marks
    // the panel stale, and the first tick with Herdr active again reads at once. A request or a
    // command still runs, and reads after it (`act()`, `refresh`): it doesn't wait for a tick.
    // `app` is Herdr's `window()`: the name `window` is the drawing one (`paint_path`).
    const win = app();
    if (win?.active === false || win?.visible === false || !this.shows()) { this.away = true; return; }
    if (this.away) { this.away = false; this.stale = true; }
    // Scrolled to the end with the scrollbar, which says nothing as it moves: the wheel does
    // (`graph()`), and this is for the rest.
    if (this.view === "graph" && this.more && !this.graphError && this.nearEnd()) this.loadMore(cx);
    const pending = this.refreshChanges(cx);
    // A read that took long is not started again at once: in a big repository an agent at
    // work changes files all the time, and the reads would run back to back.
    if (now - this.last < this.cost * 4) return;
    if (!pending && (this.stale || now - this.last > (this.on ? THERE_EVERY : HERE_EVERY))) this.refresh(cx);
    this.peek(now, cx);
    if (this.github && this.root && now - this.hubAt > (!this.hub?.repo ? HUB_AGAIN : this.hub.running ? HUB_RUNNING : HUB_EVERY)) this.readHub(cx);
    if (this.note && !this.note.error && now - this.note.at > NOTE_FOR) { this.note = null; cx.notify(); }
  }

  // Changes under the folder make the next tick read again. Only on this machine: another
  // one's folder can't be watched, and is read on a timer.
  watch(cx) {
    if (this.on || !this.root || this.watching === this.root) return;
    const root = this.root, dirs = [root];
    // A worktree keeps its refs in its repository's folder, which is somewhere else.
    if (this.common && !this.common.startsWith(`${root}/`)) dirs.push(this.common);
    // `turn` ends the loops of an earlier watch of the same folder: left alone, coming back
    // to a repository would add a loop every time.
    const turn = (this.turn = (this.turn ?? 0) + 1);
    this.watching = root;
    dirs.forEach((dir, i) => cx.spawn(async () => {
      try {
        while (this.turn === turn) {
          this.watches[i] = watchFolder(dir);
          await this.watches[i];
          if (this.turn === turn) this.stale = true;
        }
      } catch { if (this.turn === turn) this.watching = null; }
    }));
  }

  rescan(cx) {
    this.bad.clear();
    const entry = this.surveys.get(this.folder());
    if (entry) entry.at = 0;
    this.refresh(cx);
  }

  refresh(cx) {
    const { cwd, on } = this.where(), context = this.key();
    // A new selection needn't wait for the old repository's log. The request
    // identity also handles switching A -> B -> A while the first A is in flight.
    if (this.loading && context === this.context) { this.again = true; return; }
    if (context !== this.context) {
      this.reset();
      this.loading = null; this.again = false;
      this.context = context;
      this.showDraft(null);
    }
    if (!cwd) { this.error = "No folder"; return; }
    const folder = this.folder();
    this.snapshotKey = previewKey(this.wsl, on, this.choice[folder] ?? cwd);
    if (!this.root) {
      this.preview = recent(this.snapshotKey);
      const warm = recent(previewKey(this.wsl, on, cwd));
      if (warm?.inside && !this.surveys.has(folder)) {
        this.surveys.set(folder, { at: 0, on, base: cwd, preview: true, repos: warm.inside.map(root => ({ root, kind: "inside" })) });
      }
      if (this.preview || warm?.inside) cx.notify();
    }
    const request = this.loading = {};
    this.workChanges?.begin();
    this.stale = false; this.away = false; this.last = Date.now();
    cx.spawn(async (cx) => {
      try { await this.read(cwd, on, context, cx); }
      catch (e) { if (this.loading === request && this.key() === context) this.error = String(e?.message ?? e); }
      if (this.loading !== request) return;
      this.loading = null; this.cost = Date.now() - this.last;
      if (this.again) { this.again = false; this.stale = true; }
      cx.notify();
      if (this.key() === context) this.watch(cx);
    });
  }

  async read(cwd, on, context, cx) {
    const folder = this.folder(), chosen = this.choice[folder];
    const request = this.loading, current = () => this.loading === request && this.key() === context;
    // With a remembered selection the picker and the selected checkout can
    // load independently. Without one, inspect also returns any children.
    if (chosen) this.survey(cwd, on, folder, cx);
    const { at, inside, status, refs, stashes, remotes, trees } = await ops.inspect(chosen ?? cwd, on, chosen ? 0 : DIRECT);
    if (!current()) return;
    if (!at) {
      this.preview = null;
      previews.delete(this.snapshotKey);
      // The repository chosen is gone: back to the folder's own. Or the folder is in none:
      // the first one under it is shown, and the others are in the header's list.
      let under = chosen ? [] : inside.filter(d => !this.bad.has(d));
      if (!chosen) {
        const shallow = under.length > 0;
        // Don't offer Init or Clone until deeper projects have been ruled out.
        if (!shallow) under = (await ops.below(cwd, on, DEPTH)).filter(d => !this.bad.has(d));
        if (!current()) return;
        const entry = this.saveSurvey(folder, on, cwd, null, [], under);
        if (shallow) this.scanDeeper(folder, entry, cx);
      }
      // One that can't be read is not tried again: it would be chosen, fail, and be chosen.
      if (chosen) { this.bad.add(chosen); delete this.choice[folder]; } else if (under.length) this.choice[folder] = under[0];
      if (chosen || under.length) { this.remember("choice", JSON.stringify(this.choice)); this.stale = true; return; }
      // A plain folder is a valid state. Rechecking it should not clear a
      // running clone or the result of an action in the welcome view.
      if (this.root) {
        this.reset(); this.context = context; this.stale = false; this.last = Date.now();
      }
      this.noRepository = true;
      this.error = null;
      return;
    }
    if (!chosen) this.survey(cwd, on, folder, cx, at.root);
    const st = git.parseStatus(status), dirty = st.staged.length + st.unstaged.length > 0;
    const stamp = `${git.hash(refs)}:${st.oid}:${st.branch}`;
    const changed = stamp !== this.stamp || at.root !== this.root;
    const cached = recent(this.snapshotKey);
    const page = cached?.root === at.root && cached.stamp === stamp ? cached.page : null;
    this.preview = null;
    this.stamp = stamp;
    cachePreview(this.snapshotKey, { ...summary(at.root, st), stamp, page });
    // Another repository's Refs list starts with no filter and its long sections cut. Not in
    // `reset()`: that runs for every other folder of the same repository too, and a `cd` in a
    // terminal would empty what was typed. A test window's filter (`given`) comes back.
    const listed = JSON.stringify([on ?? null, at.root]);
    if (listed !== this.listed) {
      this.cards?.cancel();
      this.cards = null;
      this.listed = listed;
      this.filter(this.given ?? "");
    }
    this.root = at.root; this.on = on; this.common = at.common; this.state = at.state;
    this.noRepository = false; this.error = null;
    this.showDraft(JSON.stringify([on ?? null, at.root]));
    this.status = st;
    if (this.selection) {
      const group = groups(st).find(g => g.id === this.selection.id);
      const available = new Set(group?.files.map(f => f.path));
      for (const path of this.selection.paths) if (!available.has(path)) this.selection.paths.delete(path);
    }
    this.worktrees = worktrees(trees);
    this.remoteNames = remotes.split("\n").filter(Boolean);
    this.stashes = git.parseStashes(stashes);
    if (changed) {
      const r = git.parseRefs(refs, this.remoteNames);
      this.heads = r.heads; this.remotes = r.remotes; this.tags = r.tags.sort((a, b) => b.time - a.time);
      this.graphRequest = null; this.mergeRequest = null;
      this.merged = new Map(); this.mergedStamp = null;
      this.page = page;
      this.commits = []; this.rows = []; this.index = new Map(); this.more = false;
    }
    this.graphError = null;
    this.statsReady = false; this.statsRequest = null;
    if (this.page && (changed || Boolean(this.commits[0]?.loose) !== Boolean(dirty && st.oid))) this.history();
    // What was selected may be gone: a commit rewritten, the last change committed.
    if (this.offer && this.offer.branch !== st.branch) this.offer = null;
    if (this.sel?.kind === "work" && !dirty && !this.offer) this.sel = null;
    if (this.sel?.kind === "stash" && !this.stashes.some((s) => s.sha === this.sel.sha)) this.sel = null;
    if (!this.sel && dirty) this.sel = { kind: "work" };
    this.readView(cx);
  }

  // Independent readers publish as soon as they finish. The request objects
  // are discarded on checkout/ref changes, including switching away and back.
  readView(cx) {
    if (!this.root) return;
    if (this.view === "refs") {
      if (!this.status.oid || this.mergedStamp === this.stamp || this.mergeRequest) return;
      const request = this.mergeRequest = {}, oid = this.status.oid;
      cx.spawn(async cx => {
        try {
          const r = await this.readGit(git.mergedArgs(oid));
          if (this.mergeRequest !== request || r.code) return;
          this.merged = git.parseMerged(r.stdout);
          this.mergedStamp = this.stamp;
        } catch { /* optional branch badges */ }
        finally { if (this.mergeRequest === request) { this.mergeRequest = null; cx.notify(); } }
      });
      return;
    }
    if (this.view === "graph") {
      if (!this.page) this.readPage(cx);
      else this.selectHistory(cx);
    }
    if (this.view === "work" || this.sel?.kind === "work") this.countLines(cx);
  }

  readGit(args) { return exec("git", [...git.READ, ...args], { cwd: this.root, on: this.on }); }

  countLines(cx) {
    if (this.statsReady || this.statsRequest) return;
    const st = this.status;
    const work = st.unstaged.some(f => f.mark !== "U"), staged = st.staged.length > 0;
    if (!work && !staged) {
      this.stats = { unstaged: {}, staged: {} };
      this.statsReady = true;
      return;
    }
    const request = this.statsRequest = {};
    cx.spawn(async cx => {
      try {
        const [a, b] = await Promise.all([
          work ? this.readGit(["diff", "--numstat", "-z", "--no-renames"]) : null,
          staged ? this.readGit(["diff", "--cached", "--numstat", "-z", "--no-renames"]) : null,
        ]);
        if (this.statsRequest !== request) return;
        this.stats = { unstaged: git.parseNumstat(a?.stdout ?? ""), staged: git.parseNumstat(b?.stdout ?? "") };
        this.statsReady = true;
      } catch { /* leave the file list usable without line counts */ }
      finally { if (this.statsRequest === request) { this.statsRequest = null; cx.notify(); } }
    });
  }

  readPage(cx) {
    if (this.graphRequest || !this.root || (this.page && !this.more)) return;
    const previous = this.page, request = this.graphRequest = {};
    this.graphError = null;
    cx.spawn(async cx => {
      try {
        const args = git.logArgs(git.PAGE + 1, Boolean(this.status.oid), previous?.items.length);
        const result = await git.readLog(args => this.readGit(args), args);
        if (this.graphRequest !== request) return;
        if (result.code) throw new Error(result.stderr.trim() || "Could not read history");
        const page = git.historyPage(previous, git.parseLog(result.stdout));
        if (!page) {
          // A different commit now spans the boundary. Recheck HEAD and refs.
          this.graphRequest = null;
          this.stamp = null;
          previews.delete(this.snapshotKey);
          this.refresh(cx);
          return;
        }
        this.page = page;
        this.history();
        const cached = recent(this.snapshotKey);
        if (!previous && cached?.stamp === this.stamp && result.stdout.length < 256 * 1024) cached.page = page;
        this.graphRequest = null;
        if (this.view === "graph") this.selectHistory(cx);
      } catch (error) {
        if (this.graphRequest === request) this.graphError = String(error?.message ?? error);
      } finally {
        if (this.graphRequest === request) this.graphRequest = null;
        cx.notify();
      }
    });
  }

  selectHistory(cx) {
    if (this.target) {
      const sha = this.target;
      if (!this.index.has(sha) && this.more && this.page.items.length < 1000) return this.readPage(cx);
      this.target = null;
      if (this.index.has(sha)) return this.pick({ kind: "commit", sha }, true);
      this.say("That commit isn't in the loaded history. Load more in the graph.");
    }
    const st = this.status;
    // Of two commits compared, the one still there stays selected by itself.
    if (this.sel?.kind === "commit" && this.sel.other && !this.index.has(this.sel.other)) this.sel = { kind: "commit", sha: this.sel.sha };
    if (this.sel?.kind === "commit" && !this.index.has(this.sel.sha)) this.sel = this.sel.other ? { kind: "commit", sha: this.sel.other } : null;
    if (!this.sel && st.oid && this.index.has(st.oid)) this.sel = { kind: "commit", sha: st.oid };
    if (this.sel?.kind === "commit") this.load(this.sel.sha);
    this.between();
  }

  // A remounted panel can paint the last folder's sibling names on its first
  // frame. Never restore a checkout or Git status. at: 0 forces a new survey.
  restoreStrip(text) {
    if (!text) return;
    try {
      const { folder, at, names, wsl } = JSON.parse(text);
      const { cwd, on } = JSON.parse(folder);
      if (wsl !== this.wsl || !Number.isFinite(at) || Math.abs(Date.now() - at) >= SURVEY_EVERY ||
          !Array.isArray(names) || names.length < 2 || names.length > STRIP_MOST ||
          !names.every(name => typeof name === "string" && name && name !== "." && name !== ".." && !/[\\/\0\r\n]/.test(name))) return;
      const repos = names.map(name => ({ root: cwd + "/" + name, kind: "inside" }));
      if (!repos.some(r => r.root === this.choice[folder])) return;
      this.stripFolder = folder;
      this.surveys.set(folder, { at: 0, on, base: cwd, repos, preview: true });
    } catch { /* Ignore a damaged preference. */ }
  }

  // The repositories there are to choose from, for the folder the pane is in: the one it is
  // in, those that one is inside of, and those under it. Looked for once in a while, apart
  // from the reading of the one shown.
  saveSurvey(folder, on, dir, here, outside, inside) {
    const repos = [
      ...outside.map(root => ({ root, kind: "around" })),
      ...(here ? [{ root: here, kind: "here" }] : []),
      ...inside.map(root => ({ root, kind: "inside" })),
    ];
    const at = Date.now();
    if (!here && inside.length > 1 && inside.length <= STRIP_MOST && inside.every(root => root === dir + "/" + base(root))) {
      this.stripFolder = folder;
      this.remember("repositoryStrip", JSON.stringify({ folder, at, names: inside.map(base), wsl: this.wsl }));
    } else if (folder === this.stripFolder) {
      this.stripFolder = null;
      this.remember("repositoryStrip", "");
    }
    if (!repos.length) { this.surveys.delete(folder); return; }
    const entry = { at, on, base: dir, repos, states: this.surveys.get(folder)?.states };
    this.surveys.set(folder, entry);
    if (this.surveys.size > 30) this.surveys.delete(this.surveys.keys().next().value);
    return entry;
  }

  // The visible list starts with direct children. Keep them first when the
  // deeper scan or an ancestor lookup finishes, without changing selection.
  scanDeeper(folder, entry, cx) {
    const { base: dir, on, repos } = entry;
    const here = repos.find(r => r.kind === "here")?.root;
    const first = repos.filter(r => r.kind === "inside").map(r => r.root);
    if (first.length >= 80 && !here) return;
    cx.spawn(async cx => {
      const [outside, deep] = await Promise.all([here ? ops.around(here, on) : [], ops.below(dir, on, DEPTH)]);
      if (this.surveys.get(folder) !== entry) return;
      const inside = [...new Set([...first, ...deep.filter(d => !this.bad.has(d))])].slice(0, 80);
      if (!outside.length && inside.length === first.length) return;
      this.saveSurvey(folder, on, dir, here, outside, inside);
      cx.notify();
    });
  }

  survey(cwd, on, folder, cx, knownRoot) {
    const had = this.surveys.get(folder);
    if (had && Date.now() - had.at < SURVEY_EVERY) return;
    const entry = { repos: [], ...had, at: Date.now(), on };
    this.surveys.set(folder, entry);
    if (this.surveys.size > 30) this.surveys.delete(this.surveys.keys().next().value);
    cx.spawn(async (cx) => {
      try {
        const found = knownRoot ? null : await ops.inspect(cwd, on, DIRECT, false);
        const here = knownRoot ?? found.at?.root;
        const first = here ? await ops.below(here, on, DIRECT) : found.inside;
        const more = here || first.length;
        const inside = more ? first : await ops.below(cwd, on, DEPTH);
        if (this.surveys.get(folder) !== entry) return;
        const saved = this.saveSurvey(folder, on, here ?? cwd, here, [], inside);
        if (more) this.scanDeeper(folder, saved, cx);
      } catch {
        if (entry.preview && this.surveys.get(folder) === entry) this.surveys.delete(folder);
      }
      cx.notify();
    });
  }

  // How each of the folder's repositories stands, for the strip and the list: { root: { branch,
  // changes, ahead, behind } }. The one shown is read with the panel; the others here, once in
  // a while and only while the panel is on screen (`tick()`).
  peek(now, cx) {
    const survey = this.surveys.get(this.folder());
    if (!this.root || !survey || survey.preview || survey.repos.length < 2 || survey.peeking) return;
    if (now - (survey.peekedAt ?? 0) < Math.max(PEEK_EVERY, (survey.peekCost ?? 0) * 10)) return;
    survey.peeking = true;
    const on = survey.on ?? null, active = this.root, states = { [active]: stands(this.status) };
    const roots = survey.repos.slice(0, PEEK_MOST).map((r) => r.root).filter(root => root !== active);
    cx.spawn(async (cx) => {
      const began = Date.now();
      try {
        const results = await ops.statuses(roots, on);
        if (this.surveys.get(this.folder()) !== survey) return;
        for (const [root, status] of results) {
          if (root === this.root) continue;
          states[root] = stands(status);
          const key = previewKey(this.wsl, on, root);
          const old = recent(key);
          if (!old || old.time < began) {
            const same = old?.branch === status.branch && old?.oid === status.oid;
            cachePreview(key, { ...summary(root, status), stamp: same ? old.stamp : null, page: same ? old.page : null });
          }
        }
      } catch { /* Other repositories remain selectable if their status is unavailable. */ }
      finally {
        survey.states = states; survey.peekedAt = Date.now(); survey.peekCost = Date.now() - began; survey.peeking = false;
      }
      cx.notify();
    });
  }

  // What is known of how the folder's repositories stand, the one shown as read just now.
  states(survey) {
    const out = { ...(survey?.states ?? {}) };
    if (this.root) out[this.root] = stands(this.status);
    return out;
  }

  // Shows another of the folder's repositories (`to`: its top folder).
  choose(to) {
    const folder = this.folder(), survey = this.surveys.get(folder);
    // The folder's own is the default: choosing it is choosing nothing.
    if (survey?.repos.some((r) => r.kind === "here" && r.root === to)) delete this.choice[folder]; else this.choice[folder] = to;
    this.remember("choice", JSON.stringify(this.choice));
    this.stale = true;
  }

  // Keep the synthetic working row outside the paged Git records.
  history() {
    const commits = this.page.items.slice(), dirty = this.status.staged.length || this.status.unstaged.length;
    const head = this.status.oid;
    this.more = Boolean(this.page.next) && commits.length < MOST;
    if (dirty && head) commits.unshift({ sha: WORK, parents: [head], loose: true, subject: "Uncommitted changes", time: 0, author: "" });
    const placed = lanes(commits);
    this.commits = commits; this.rows = placed.rows; this.width = Math.max(1, Math.min(placed.width, LANES));
    this.index = new Map(commits.map((c, i) => [c.sha, i]));
    // What points at each commit: a local branch and its remote one in the same place are one.
    const pills = new Map(), add = (sha, pill) => { if (!pills.has(sha)) pills.set(sha, []); pills.get(sha).push(pill); };
    const synced = new Set();
    for (const h of this.heads) {
      const same = h.upstream && Boolean(this.remoteIndex().shas.get(h.upstream)?.has(h.sha));
      if (same) synced.add(h.upstream);
      add(h.sha, { kind: "head", name: h.name, current: h.name === this.status.branch, synced: Boolean(same) });
    }
    for (const r of this.remotes) if (!synced.has(r.name)) add(r.sha, { kind: "remote", name: r.name });
    for (const t of this.tags) add(t.sha, { kind: "tag", name: t.name });
    if (head && !this.status.branch) add(head, { kind: "detached", name: "HEAD", current: true });
    for (const list of pills.values()) list.sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)));
    this.pills = pills;
  }

  // A commit's files (a stash is a commit too), read once. `base`: the files
  // that differ between that commit and this one instead, kept under both their names.
  load(sha, stash, base) {
    const key = base ? `${base}..${sha}` : sha;
    if (this.details.has(key)) return;
    const root = this.root, on = this.on, wsl = this.wsl, entry = { loading: true };
    this.details.set(key, entry);
    if (this.details.size > 60) this.details.delete(this.details.keys().next().value);
    const ask = (args) => exec("git", [...git.READ, ...args], { cwd: root, on });
    if (!stash && !base) {
      const parent = this.commits[this.index.get(sha)]?.parents[0] ?? null;
      const req = { root, on, source: { kind: "commit", sha, parent } };
      this.spawn(async cx => {
        try {
          const saved = commitDiff.lookup(req, wsl);
          entry.files = saved?.files ?? await commitDiff.readFiles(ask, req.source);
          if (!saved && this.details.get(sha) === entry && this.view === "graph" && this.sel?.sha === sha && !this.sel.other)
            commitDiff.remember(req, wsl, entry.files, ask, cx);
        } catch (e) { entry.error = String(e?.message ?? e); }
        entry.loading = false;
        cx.notify();
      });
      return;
    }
    this.spawn(async (cx) => {
      try {
        const from = base || `${sha}^1`;
        const [names, stats, line] = await Promise.all([
          ask(["diff", "--name-status", "-z", "--no-renames", from, sha]),
          ask(["diff", "--numstat", "-z", "--no-renames", from, sha]),
          base ? ask(["merge-base", "--is-ancestor", base, sha]) : null,
        ]);
        if (base && names.code !== 0) throw new Error(names.stderr.trim() || "git diff failed");
        // Git answers 1 when the older commit is not behind the newer one: the two are on
        // separate lines of history, and the diff also undoes what only the older one has.
        entry.apart = line?.code === 1;
        const counts = git.parseNumstat(stats.stdout);
        entry.files = git.parseNameStatus(names.stdout).map((f) => ({ ...f, ...(counts[f.path] ?? {}) }));
        if (stash) {
          // The files git didn't have yet are in a commit of their own, when there were any.
          const extra = await ask(["rev-parse", "-q", "--verify", `${sha}^3`]);
          if (extra.code === 0) {
            const list = await ask(["ls-tree", "-r", "-z", "--name-only", `${sha}^3`]);
            for (const path of list.stdout.split("\0").filter(Boolean)) entry.files.push({ path, mark: "U", untracked: true });
          }
        }
      } catch (e) { entry.error = String(e?.message ?? e); }
      entry.loading = false;
      if (this.wanted?.key === key) this.first();
      cx.notify();
    });
  }

  // Starts a task from where there is no cx to start one with: the next draw does (every
  // caller asks for one).
  spawn(body) { this.tasks.push(body); }

  readHub(cx) {
    if (this.hubBusy || !this.root) return;
    const root = this.root, on = this.on;
    this.hubBusy = true; this.hubAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const repo = this.hubRoot === root && this.hub?.repo ? this.hub.repo : await hub.repo(root, on);
        const data = repo ? await hub.read(root, on) : {};
        if (this.github && this.root === root && this.on === on) {
          this.hub = { repo, ...data }; this.hubRoot = root;
          if (!repo) this.say("No GitHub data. Check the remote and gh login.");
          cx.notify();
        }
      } catch { /* no marks */ }
      this.hubBusy = false;
    });
  }

  // The open pull request of a branch. One from a fork (the person's own, when this
  // repository is a fork) counts only when it is of the commit the branch, or its upstream,
  // is at: a branch of the same name somewhere else is not this one.
  // Remote branches and pull requests by name, built once for each list read: `pullOf()` runs for
  // every local branch on every render, and a scan per branch of thousands of remote branches and
  // pull requests outlasts the render's time limit ("interrupted").
  remoteIndex() {
    if (this._remoteIdx?.src !== this.remotes) {
      const first = new Map(), shas = new Map();
      for (const r of this.remotes) {
        if (!first.has(r.name)) first.set(r.name, r.sha);
        if (!shas.has(r.name)) shas.set(r.name, new Set());
        shas.get(r.name).add(r.sha);
      }
      this._remoteIdx = { src: this.remotes, first, shas };
    }
    return this._remoteIdx;
  }

  prIndex() {
    const prs = this.hub?.prs ?? [];
    if (this._prIdx?.src !== prs) {
      const map = new Map();
      for (const p of prs) { if (!map.has(p.branch)) map.set(p.branch, []); map.get(p.branch).push(p); }
      this._prIdx = { src: prs, map };
    }
    return this._prIdx.map;
  }

  pullOf(h) {
    const upstream = h.upstream ? this.remoteIndex().first.get(h.upstream) : null;
    return (this.prIndex().get(h.name) ?? []).find((p) => !p.cross || p.oid === h.sha || (upstream && p.oid === upstream)) ?? null;
  }

  // What every request and menu needs to know about the repository as it is shown.
  about() {
    return { root: this.root, on: this.on, branch: this.status.branch, head: this.status.oid,
      remotes: this.remoteNames, hub: this.hub?.repo?.url ?? null, github: this.github };
  }

  expected() { return { branch: this.status.branch, refs: [["HEAD", this.status.oid]] }; }

  // Runs a request, from a button here or left by a menu or a dialog.
  ask(r, cx) {
    if (!this.root || this.context !== this.key()) return;
    const request = { root: this.root, on: this.on, ...r, expect: { ...this.expected(), ...r.expect } };
    cx.spawn(async (cx) => { await this.act(request, cx); cx.notify(); });
  }

  async act(r, cx) {
    if (this.preview || this.context !== this.key()) return;
    if (r.op === "init" || r.op === "clone") {
      if (this.busy || this.where().cwd !== r.root) return;
      const context = this.context;
      this.busy = r.op; this.busyAt = Date.now(); this.note = null; cx.notify();
      const result = await ops.perform(r);
      const root = r.op === "clone" ? r.root.replace(/[\\/]$/, "") + "/" + r.folder : r.root;
      if (!result.error) setShared("loopy-git.status", { root, on: r.on ?? null, op: r.op, at: Date.now() });
      if (context !== this.key()) return;
      this.busy = null;
      if (result.error) this.note = { ...result, at: Date.now() };
      else {
        if (r.op === "clone") run("tab.new", { folder: root });
        this.refresh(cx);
      }
      return;
    }
    if (!this.root || this.root !== r.root || this.on !== (r.on ?? null)) return;
    if (r.op === "generate") { this.generate(cx, r.writer); return; }
    if (r.op === "choose-writer") { this.chooseWriter(); return; }
    if (r.op === "github") {
      this.github = !this.github;
      if (this.github) this.readHub(cx); else this.hub = null;
      return;
    }
    if (r.op === "sync-request") { this.sync(cx); return; }
    if (r.op === "commit-options") { this.commit(cx, r.mode); return; }
    if (r.op === "resolve") { this.resolve(r.path); return; }
    if (r.op === "worktree-open") {
      if (this.worktrees.some(w => w.path === r.folder)) run("tab.new", { folder: r.folder });
      return;
    }
    if (r.op === "tools") { this.menu({ kind: r.kind }); return; }
    if (r.op === "diff" || r.op === "graph") { this.review(r.op === "diff" ? "work" : "graph"); return; }
    if (r.op === "failure") {
      const repo = hub.runRepo(r.run, this.hub?.repo?.url);
      if (repo) openOverlay({ mod: MOD, kind: "window", key: "git-graph.failure", width: 0.65, height: 0.67,
        props: { failure: { root: r.root, on: r.on, repo, run: r.run } } });
      else if (/^https:\/\//.test(r.run?.url || "")) cx.open_url(r.run.url);
      return;
    }
    if (r.op === "copy") { cx.write_to_clipboard(String(r.text ?? "")); this.say("Copied"); return; }
    if (r.op === "url") { if (/^https:\/\//.test(r.url ?? "")) cx.open_url(r.url); return; }
    if (r.op === "edit") { this.edit(r.path); return; }
    if (r.op === "history") { this.fileHistory(r.path, r.tab); return; }
    if (r.op === "choose-review-base") { this.branches(r); return; }
    if (r.op === "review-branch") {
      this.pane(DIFF, { root: this.root, source: { kind: "branch", branch: r.branch, base: r.base } }, r.tab);
      return;
    }
    if (r.op === "show") { this.go(r.sha, true, cx); return; }
    if (r.op === "compare") {
      // The full graph knows both endpoints even when the sidebar is still
      // on Changes, or has not requested the page containing these commits.
      if (typeof r.selectedOlder === "boolean" && git.oid(r.sha) && git.oid(r.with) && r.sha !== r.with) {
        const [from, to] = r.selectedOlder ? [r.with, r.sha] : [r.sha, r.with];
        this.pane(DIFF, { root: this.root, source: { kind: "compare", from, to, title: short(from) + " → " + short(to) } }, r.tab);
        return;
      }
      // With the commit that was selected when the menu opened, if both are still shown. The
      // menu's choice is a command, where a click on a row only selects: Git Diff opens on
      // the first file that differs, in the tab the menu was opened in.
      if (!this.index.has(r.sha) || !this.index.has(r.with) || r.sha === r.with) return;
      this.pick({ kind: "commit", sha: r.with, other: r.sha });
      const p = this.pair();
      this.wanted = { key: `${p.from.sha}..${p.to.sha}`, tab: r.tab ?? null };
      if (this.details.get(this.wanted.key)?.loading === false) this.first();
      return;
    }
    if (r.op === "pick-branch") { await this.pickBranch(r, cx); return; }
    if (r.op === "repo") { this.choose(r.to); this.refresh(cx); return; }
    if (r.op === "open-checkout") { await this.openCheckout(r, cx); return; }
    if (r.op === "writer") {
      if (!write.writer(r.id)) return;
      this.writer = r.id;
      this.remember("writer", r.id);
      if (this.note?.writer) this.note = null;
      return;
    }
    if (this.busy) { this.note = { error: "Something is still running: try again in a moment", at: Date.now() }; return; }
    this.job = r;
    this.busy = r.op; this.busyAt = Date.now(); this.note = null;
    cx.notify();
    const key = JSON.stringify([r.on ?? null, r.root]);
    const draft = this.drafts.get(key);
    const revision = draft?.revision;
    const done = await ops.perform(r);
    // A tab switch can retire this panel while Git still updates the old
    // checkout. Notify its other views even after a partial failure.
    if (!done.removal && !done.unmerged) setShared("loopy-git.status", { root: r.root, on: r.on ?? null, op: r.op, at: Date.now() });
    if (!done.error && (r.op === "commit" || r.op === "amend")) {
      this.writers.delete(key);
      if (draft) {
        delete draft.suggestion;
        if (draft.revision === revision && draft.text.trim() === r.message) this.setDraft(key, "");
      }
    }
    if (this.job !== r || key !== this.draftKey) return;
    this.job = null; this.busy = null;
    if (done.removal) {
      const { folder, branch, ignored } = done.removal;
      const label = branch || folder.split("/").pop();
      if (this.context !== this.key()) return;
      openOverlay({ mod: MOD, kind: "dialog", width: 480, height: ignored.length ? 306 : 188, props: { confirm: {
        title: `Remove ${label}?`,
        detail: ignored.length ? "Removing this worktree permanently deletes the ignored paths below and their contents."
          : `Remove the clean worktree at ${folder}?` + (branch ? " Its branch is kept." : ""),
        button: "Remove Worktree",
        request: { ...r, op: "worktree-remove", removal: done.removal },
      } } });
      return;
    }
    if (done.unmerged) {
      openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 188, props: { confirm: {
        title: `Delete “${r.name}” anyway?`,
        detail: "This branch isn’t fully merged. You may lose commits that exist only on this branch. Remote branches won’t change.",
        button: "Delete Anyway",
        request: { ...r, force: true },
      } } });
      return;
    }
    if (done.error) this.note = { ...done, at: Date.now() };
    else {
      if (r.op === "stage" || r.op === "unstage") this.selection = null;
      if (done.note) this.say(done.note);
      // A commit offers its push in the Commit button's place, until something else is chosen.
      if (r.op === "commit") { this.offer = { branch: r.expect?.branch ?? null }; this.sel = { kind: "work" }; }
      if (r.op === "push") this.offer = null;
      // A new branch or tag is somewhere in the graph: show where.
      if ((r.op === "branch" || r.op === "tag") && this.index.has(r.at)) this.pick({ kind: "commit", sha: r.at }, true);
    }
    this.stale = true;
    this.refresh(cx);
    if (!done.error && (r.op === "push" || r.op === "tag-push")) this.hubAt = 0;
  }

  say(text) { this.note = { text, at: Date.now() }; }

  current() { return this.heads.find((h) => h.name === this.status.branch) ?? null; }

  branches(review = null) {
    if (!this.root) return;
    const { root, on, branch } = this.about();
    const local = this.heads.map((h) => ({ ...h, ref: "refs/heads/" + h.name, current: h.name === branch, remote: false }));
    const tracks = new Map(local.filter((h) => h.upstream).map((h) => [h.upstream, h]));
    const remote = this.remotes.map((h) => {
      const tracking = tracks.get(h.name);
      return { ...h, ref: "refs/remotes/" + h.name, remote: true, checkedOut: Boolean(tracking?.checkedOut && !tracking.current), ahead: tracking?.ahead, behind: tracking?.behind };
    });
    const recent = (a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)) || b.time - a.time || a.name.localeCompare(b.name);
    const refs = [...local.sort(recent), ...remote.sort(recent)];
    const target = { root, on, branch, refs };
    if (review) {
      const preferred = ["refs/remotes/origin/main", "refs/heads/main", "refs/remotes/origin/master", "refs/heads/master"];
      const rank = (ref) => preferred.includes(ref) ? preferred.indexOf(ref) : preferred.length;
      target.refs = refs.sort((a, b) => rank(a.ref) - rank(b.ref));
      target.tab = review.tab;
      target.branch = review.branch;
    }
    openOverlay({ mod: MOD, kind: "dialog", width: 540, height: 430, props: {
      [review ? "reviewBase" : "branchPicker"]: target,
    } });
  }

  async pickBranch(r, cx) {
    const row = r.row;
    const local = row.remote
      ? this.heads.find((h) => h.upstream === row.name && h.name === row.branch)
        ?? this.heads.find((h) => h.upstream === row.name)
      : this.heads.find((h) => h.name === row.name);
    if (local?.name === this.status.branch) return;
    if (local?.checkedOut) {
      await this.openCheckout({ ...r, branch: local.name }, cx);
      return;
    }
    if (row.remote && !local && this.heads.some((h) => h.name === row.branch)) {
      this.note = { error: `Local branch “${row.branch}” already exists with a different upstream.`, at: Date.now() };
      return;
    }
    const expect = local && row.remote ? { ...r.expect, refs: [...r.expect.refs, ["refs/heads/" + local.name, local.sha]] } : r.expect;
    await this.act(row.remote && !local
      ? { ...r, op: "track", name: row.ref, expect }
      : { ...r, op: "switch", branch: local?.name ?? row.name, expect }, cx);
  }

  async openCheckout(r, cx) {
    const tab = focused()?.tab, key = this.key();
    this.checkoutRequest = r;
    this.say("Looking for open checkouts…");
    cx.notify();
    try {
      const places = await checkout.find(r);
      if (this.checkoutRequest !== r || this.key() !== key || focused()?.tab !== tab) return;
      if (!places.length) { this.say("No open terminal is in this branch’s checkout."); return; }
      this.note = null;
      if (places.length > 1) { this.menu({ kind: "checkouts", name: r.branch, places }); return; }
      run("tab.select", { id: places[0].tab });
      run("pane.focus", { pane: places[0].pane });
    } catch (e) {
      if (this.checkoutRequest === r && this.key() === key) this.note = { error: String(e?.message ?? e), at: Date.now() };
    }
  }

  pull(cx) {
    const h = this.current();
    if (h?.upstream && !h.gone) this.ask({ op: "pull", expect: { branch: h.name } }, cx);
  }

  // Where the current branch is pushed: its upstream, or `origin` (and it starts tracking it).
  pushTarget() {
    const h = this.current();
    if (!h) return null;
    if (h.upstream && !h.gone && h.remote && h.remoteBranch) return { remote: h.remote, remoteBranch: h.remoteBranch, track: false, label: h.upstream };
    if (h.upstream) return null;
    const remote = this.remoteNames.includes("origin") ? "origin" : this.remoteNames[0];
    return remote ? { remote, remoteBranch: h.name, track: true, label: `${remote}/${h.name}` } : null;
  }

  push(cx) {
    const h = this.current(), to = this.pushTarget();
    if (h && to) this.ask({ op: "push", branch: h.name, remote: to.remote, remoteBranch: to.remoteBranch, track: to.track, expect: { refs: [[`refs/heads/${h.name}`, h.sha]] } }, cx);
  }

  // Only a picker selection is saved. A choice made while the check runs still wins.
  checkWriters(cx) {
    if (this.checkingWriters) return;
    this.checkingWriters = true;
    if (this.note?.writer) this.note = null;
    cx.spawn(async (cx) => {
      try {
        this.writerTools = await write.available();
        this.writerCheckError = null;
      } catch (e) {
        this.writerTools = new Set();
        this.writerCheckError = `Could not check local writers. ${e.message ?? e}`;
      }
      this.checkingWriters = false;
      if (this.note?.writer && !this.note.error) this.note = null;
      cx.notify();
    });
  }

  chooseWriter() {
    const writers = write.WRITERS.map(({ id, label, tool }) => ({
      id, label: this.writerTools && !this.writerCheckError && !this.writerTools.has(tool) ? `${label} (missing)` : label,
    }));
    this.menu({ kind: "writer", writers, writer: write.writer(this.writer, this.writerTools)?.id });
  }

  writerProblem(who) {
    if (this.checkingWriters) return "Checking local writers…";
    if (this.writerCheckError) return this.writerCheckError;
    if (!who && this.writer) return "The saved writer is no longer supported. Choose another writer.";
    if (!who) return "Install and sign in to Claude Code, Codex or Copilot CLI on this computer, then run Git: Refresh.";
    if (!this.writerTools?.has(who.tool)) return `${who.label} is unavailable. Install ${who.tool} locally and run Git: Refresh, or choose another writer.`;
    return null;
  }

  // Asks the chosen program for the commit message, and puts what it wrote in the field.
  generate(cx, approvedWriter) {
    const st = this.status, root = this.root, on = this.on;
    if (this.writing || !root || !(st.staged.length + st.unstaged.length)) return;
    const who = write.writer(this.writer, this.writerTools), key = this.draftKey;
    const problem = this.writerProblem(who);
    if (problem) {
      this.note = this.checkingWriters ? { text: problem, writer: true, at: Date.now() } : { error: problem, writer: true, at: Date.now() };
      return;
    }
    // The palette can run from Refs, a selected commit or before a new check has drawn.
    if (approvedWriter !== who.id) {
      confirm("Generate commit message?", `Send ${st.staged.length ? "the staged diff" : "the changes including untracked files"}, branch and recent commit messages to ${who.label} through its local CLI? Check for secrets first.`,
        "Send & Generate", { op: "generate", root, on, writer: who.id });
      return;
    }
    const draft = this.drafts.get(key) ?? { text: "", revision: 0 };
    this.drafts.set(key, draft);
    const revision = draft.revision, job = { at: Date.now(), who };
    this.writers.set(key, job); this.note = null;
    cx.spawn(async (cx) => {
      let done;
      try {
        const facts = await write.gather({
          root, on, staged: st.staged.length > 0, head: Boolean(st.oid),
          fresh: st.unstaged.filter((f) => f.mark === "U").map((f) => f.path),
          read: (path) => readTextFile(path, { on }),
        });
        done = facts.error ? facts : await write.write(who, write.prompt({ ...facts, branch: st.branch }));
      } catch (e) { done = { error: String(e?.message ?? e) }; }
      if (this.writers.get(key) !== job) return;
      this.writers.delete(key);
      if (done.error) {
        if (key === this.draftKey) this.note = { error: done.error, writer: true, at: Date.now() };
      } else if (draft.revision === revision) {
        delete draft.suggestion;
        this.setDraft(key, done.message);
      } else {
        draft.suggestion = done.message;
      }
      cx.notify();
    });
  }

  commit(cx, mode = "commit") {
    const message = this.message.trim(), st = this.status;
    if (this.busy || this.state || !this.root) return;
    const request = { root: this.root, on: this.on, message, expect: this.expected() };
    if (mode === "amend") return confirm("Amend last commit?", "Replace the tip with the staged changes. An empty message keeps its original text.", "Amend", { ...request, op: "amend" });
    if (!message || !(st.staged.length + st.unstaged.length)) return;
    if (st.unstaged.some(f => f.mark === "!")) { this.say("Resolve conflicts before committing."); return; }
    const r = { ...request, op: "commit", signoff: mode === "signoff", all: !st.staged.length || mode === "all" };
    if (r.all) confirm("Stage and commit all changes?", "Includes tracked changes and new, untracked files in this repository.", "Commit All", r);
    else this.ask(r, cx);
  }

  sync(cx) {
    const to = this.pushTarget(), current = this.current();
    if (!to || !current) { this.say("Choose an upstream remote first."); return; }
    const r = { root: this.root, on: this.on, branch: current.name, sha: current.sha, expect: this.expected(), ...to };
    if (to.track) confirm("Publish branch?", `Push ${current.name} to ${to.label} and set it as the upstream.`, "Publish", { ...r, op: "push" });
    else confirm("Sync Changes?", `Pull from ${to.label} by fast-forward, then push local commits. Sync stops if the branches have diverged.`, "Sync", { ...r, op: "sync" });
  }

  resolve(path) {
    if (!this.status.unstaged.some(f => f.path === path && f.mark === "!")) return;
    openOverlay({ mod: MOD, kind: "dialog", modal: true, width: 0.85, height: 0.85,
      props: { mergeEditor: { root: this.root, on: this.on, path, expect: this.expected() } } });
  }

  review(kind, path, group) {
    this.pane(DIFF, { root: this.root, source: { kind }, path, group });
  }

  // `reveal`: also scroll the graph to it. Not for a click on a row, which is on screen.
  pick(sel, reveal) {
    this.sel = sel;
    if (sel.kind !== "work") this.offer = null;
    if (sel.kind === "commit") {
      this.load(sel.sha);
      this.between();
      const at = this.index.get(sel.sha);
      if (reveal && at !== undefined) this.scroll.scroll_to_item(at, "center");
    } else if (sel.kind === "stash") this.load(sel.sha, true);
  }

  // Puts away what was chosen (a stash, in the Refs view): back to what a read selects by
  // itself, what is not committed or else HEAD's commit.
  unpick() {
    const st = this.status;
    this.sel = st.staged.length + st.unstaged.length ? { kind: "work" } : st.oid && this.index.has(st.oid) ? { kind: "commit", sha: st.oid } : null;
    if (this.sel?.kind === "commit") this.load(this.sel.sha);
  }

  // A second commit, to compare with the one selected (a Shift-click on its row, or the
  // menu's "Compare with Selected Commit"): `sel.other`. The first one stays, so another
  // Shift-click changes the second. With no commit selected, or on the selected one itself,
  // it is a plain click.
  compare(sha) {
    const s = this.sel;
    if (s?.kind !== "commit" || s.sha === sha || !this.index.has(sha)) this.pick({ kind: "commit", sha });
    else this.pick({ kind: "commit", sha: s.sha, other: sha });
  }

  // The two commits compared, the older one first: { from, to }, or null with one selected.
  // The older one is the lower row. The log is read with `--date-order`, which shows no
  // commit before its children, so the lower row is never a child of the upper one: whichever
  // was clicked first, the diff reads forward in time.
  pair() {
    const s = this.sel;
    if (s?.kind !== "commit" || !s.other) return null;
    const a = this.index.get(s.sha), b = this.index.get(s.other);
    if (a === undefined || b === undefined || a === b) return null;
    return { from: this.commits[Math.max(a, b)], to: this.commits[Math.min(a, b)] };
  }

  // Reads what the two commits compared differ by, once.
  between() {
    const p = this.pair();
    if (p) this.load(p.to.sha, false, p.from.sha);
  }

  // Opens the first file of the comparison the menu asked for (`wanted`), now that its files
  // are read. Not when something else was selected meanwhile.
  first() {
    const w = this.wanted, p = this.pair();
    this.wanted = null;
    if (!w || !p || w.key !== `${p.from.sha}..${p.to.sha}`) return;
    const file = this.details.get(w.key)?.files?.[0];
    if (file) this.show(file.path, null, w.tab);
  }

  // Whether a press on a commit adds it to the one selected: with Shift, or with the key that
  // adds one item to a selection, Cmd on a Mac and Ctrl elsewhere (on a Mac a Ctrl-click is
  // a right-click).
  adds(m) {
    return Boolean(m?.shift || (app()?.platform === "macos" ? m?.platform : m?.control));
  }

  // Scrolls the graph to a commit and leaves the selection as it is: for the two commits of
  // a comparison, which can be far apart.
  reveal(sha) {
    const at = this.index.get(sha);
    if (at === undefined) return;
    if (this.view !== "graph") this.setView("graph");
    this.scroll.scroll_to_item(at, "center");
  }

  // Selects the commit a branch or a tag leads to. `graph`: and goes to it in the graph. A
  // click in the Refs view stays there: a second click must find the same row (it switches).
  // There a commit that was not read is only not selected: nothing was asked to be shown.
  go(sha, graph, cx) {
    if (graph && !this.index.has(sha)) {
      this.target = sha;
      this.setView("graph", cx);
      return;
    }
    if (!this.index.has(sha)) {
      this.sel = { kind: "commit", sha };
      return;
    }
    if (graph) this.setView("graph");
    this.pick({ kind: "commit", sha }, true);
  }

  // Whether the graph is shown scrolled to within a screen of its end. The handle tells of the
  // last layout: one of another list (another repository, before a page came) is not believed.
  // A row is drawn a whole number of the screen's pixels tall, so at a zoom the list is up to a
  // pixel a row longer than ROW says (26154 for 1000 rows at 1.3).
  nearEnd() {
    const s = this.scroll, high = s.content_size().height, view = s.viewport_size().height, n = this.commits.length;
    if (!high || !view || Math.abs(high - Math.max(n * ROW, view)) > n + ROW * 2) return false;
    return s.offset().y + view >= high - Math.max(view, ROW * 20);
  }

  // Appending a page never re-runs status, refs or line counts.
  loadMore(cx) {
    if (!this.more || this.graphRequest) return;
    this.readPage(cx);
    cx.notify();
  }

  setView(view, cx) {
    this.view = view;
    if (view !== "graph") { this.target = null; this.cards?.cancel(); }
    if (this.root) {
      if (cx) this.readView(cx);
      else this.spawn(cx => { if (this.view === view) this.readView(cx); cx.notify(); });
    }
    this.hot = null;
    this.remember("view", view);
  }

  fold(name) {
    this.folded[name] = !isFolded(this.folded, name);
    this.remember("folded", JSON.stringify(this.folded));
  }

  // The Refs view's filter, set from here: the field says nothing of a value it was given.
  filter(text) {
    this.query = text;
    this.all = {};
    if (this.find.value() !== text) this.find.set_value(text);
  }

  // Whether the lower half has been there long enough to be clicked on purpose. In the Refs
  // view it comes in under the pointer when a stash is clicked low in the list: the second
  // click of a double-click would land on it, on Apply at worst.
  settled() { return Date.now() - (this.shifted ?? 0) > 500; }

  menu(m) {
    const all = { ...this.about(), tab: focused()?.tab, ...m };
    if (m.kind === "commit" && !all.on) {
      const commit = this.commits[this.index.get(m.sha)];
      const info = commit?.info;
      if (info) all.info = { author: info.author, date: info.date, message: info.message };
    }
    if (m.kind === "worktrees") all.trees = this.worktrees;
    if (m.kind === "repo" || m.kind === "work") {
      all.staged = this.status.staged.length;
      all.unstaged = this.status.unstaged.length;
    }
    if (m.kind === "work" || (m.kind === "file" && m.work)) {
      const { staged, unstaged } = this.status;
      all.untrackedOnly = !staged.length && unstaged.every((file) => file.mark === "U");
    }
    if (this.root && any(all)) openOverlay({ mod: MOD, kind: "popup", width: m.kind === "repos" ? 360 : 268, height: height(all), props: { menu: all } });
  }

  // The pane of `mod` in the focused tab takes what was left for it in shared state, or one
  // is split in beside the focused pane.
  pane(mod, ask, targetTab) {
    const f = focused(), tab = targetTab ?? f?.tab;
    if (targetTab && targetTab !== f?.tab) return;
    if (!tab || !this.root) return;
    const here = panes().filter((p) => p.tab === tab), there = here.find((p) => p.mod === mod);
    const beside = here.find((p) => p.pane === f.pane) ?? here[0];
    if (!there && !beside) return;
    const zoom = mod === DIFF && !there;
    setShared(`${mod}.open`, { tab, on: this.on ?? null, at: Date.now(), ...(zoom ? { maximize: true } : {}), ...ask });
    if (there) run("pane.focus", { pane: there.pane });
    else run("pane.split", { pane: beside.pane, direction: "right", mod, props: { tab } });
  }

  // Shows a file's diff: of what is not committed (`group`: "staged" or "unstaged"), of a
  // commit, of a stash or between two commits.
  // `tab`: only when that tab is still the focused one (a menu's choice, answered later).
  show(path, group, tab) {
    const s = this.sel, pair = this.pair();
    if (!s) return;
    let source;
    if (pair) {
      const { from, to } = pair, apart = this.details.get(`${from.sha}..${to.sha}`)?.apart;
      source = { kind: "compare", from: from.sha, to: to.sha, title: `${short(from.sha)} → ${short(to.sha)}`, sub: `${apart ? "Separate lines of history · " : ""}${from.subject} → ${to.subject}` };
    } else if (s.kind === "work") source = { kind: "work" };
    else if (s.kind === "stash") {
      const stash = this.stashes.find((x) => x.sha === s.sha);
      source = { kind: "stash", sha: s.sha, title: stash?.subject ?? "Stash", sub: stash?.ref ?? "" };
    } else {
      const c = this.commits[this.index.get(s.sha)];
      if (!c) return;
      source = { kind: "commit", sha: c.sha, parent: c.parents[0] ?? null, title: c.subject, sub: `${short(c.sha)} · ${c.author} · ${git.when(c.time)}` };
      // The panel keeps more lists than the shared patch cache.
      commitDiff.remember({ root: this.root, on: this.on, source }, this.wsl, this.details.get(s.sha)?.files);
    }
    this.pane(DIFF, { root: this.root, source, path, group: group ?? null }, tab);
  }

  edit(path) {
    this.pane(EDITOR, { path: `${this.root}/${path}` });
  }

  // Shows the commits that changed a file, in the tab's diff pane. From a commit's file, or
  // one of a comparison, that commit (the newer one) is the one shown first.
  // `tab`: only when that tab is still the focused one (a menu's choice, answered later).
  fileHistory(path, tab) {
    const s = this.sel, pair = this.pair();
    const at = pair ? pair.to.sha : s?.kind === "commit" ? s.sha : null;
    this.pane(DIFF, { root: this.root, source: { kind: "history", path, ...(at ? { at } : {}) } }, tab);
  }

  // ---- drawing

  color(t, n) {
    const palette = [t.ansi4, t.ansi5, t.ansi2, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi13];
    return t[`branch${n % 5 + 1}`] ?? palette[n % palette.length];
  }

  // Whose commit a row is: the author's initials in a circle, in a color of the theme that is
  // always the same for a name. So one author among others stands out without being read.
  author(name, t) {
    const palette = [t.ansi4, t.ansi2, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi10, t.ansi13, t.ansi11, t.ansi14, t.ansi9];
    const color = palette[Math.abs(git.hash(name)) % palette.length];
    return div().flex_none().w(AVATAR).h(AVATAR).rounded(AVATAR / 2).bg(color + "30").flex().items_center().justify_center()
      .text_size(10.5).font_semibold().text_color(color).child(git.initials(name));
  }

  // One line of the graph, as a shape. The same few shapes make every row, so each is made
  // once and kept: making them again on every draw fills the memory all mods share.
  path(x1, y1, x2, y2, loose) {
    const id = `${x1},${y1},${x2},${y2},${loose}`;
    let p = this.paths.get(id);
    if (!p) {
      const b = PathBuilder.stroke(1.5).move_to(x1, y1);
      if (x1 === x2) b.line_to(x2, y2);
      // Into a commit from above, the line leaves straight down and arrives level; out of
      // one to below, it leaves level and arrives straight down.
      else if (y1 === 0) b.cubic_bezier_to(x2, y2, x1, y2 * 0.7, x1, y2);
      else b.cubic_bezier_to(x2, y2, x2, y1, x2, y1 + (y2 - y1) * 0.3);
      if (loose) b.dash_array([2, 2]);
      p = b.build();
      if (this.paths.size > 4000) this.paths.clear();
      this.paths.set(id, p);
    }
    return p;
  }

  cell(row, commit, t, head) {
    const x = (lane) => PAD + Math.min(lane, LANES - 1) * LANE, ys = [0, ROW / 2, ROW];
    const color = this.color(t, row.color), cx = x(row.lane);
    const el = div().relative().w(PAD * 2 + (this.width - 1) * LANE).h(ROW).flex_none();
    for (const [a, ay, b, by, c, loose] of row.lines) {
      el.child(window.paint_path(this.path(x(a), ys[ay], x(b), ys[by], loose ? 1 : 0), this.color(t, c)).absolute().top(0).left(0).size_full());
    }
    const work = commit.sha === WORK, merge = commit.parents.length > 1;
    // HEAD is a ring; what is not committed, and a merge, are hollow; the rest are dots.
    if (head) el.child(div().absolute().left(cx - 5).top(ROW / 2 - 5).w(10).h(10).rounded(5).bg(t.background).border(2).border_color(color));
    else if (work || merge) el.child(div().absolute().left(cx - 4).top(ROW / 2 - 4).w(8).h(8).rounded(4).bg(t.background).border(1.5).border_color(color));
    else el.child(div().absolute().left(cx - 3.5).top(ROW / 2 - 3.5).w(7).h(7).rounded(3.5).bg(color));
    return el;
  }

  pill(p, t, color) {
    const el = h_flex().flex_shrink(1).min_w(28).max_w(104).h(19).px(5).gap(3).items_center().rounded(4).text_size(FONT.meta);
    if (p.kind === "tag") el.border_1().border_color(t.border).text_color(t.muted);
    else if (p.current) el.bg(t.accent + "20").text_color(t.accent).font_medium();
    else if (p.kind === "head") el.bg(color + "1c").text_color(t.foreground);
    else el.border_1().border_color(t.border).text_color(t.muted);
    if (branchPill(p)) el.id(`git-graph-branch-${p.kind}-${p.name}`);
    if (p.kind === "tag") el.child(svg(ICON("tag")).size(9).flex_none());
    el.child(div().min_w(0).truncate().child(p.name));
    if (p.synced) el.child(svg(ICON("remote")).size(9).flex_none().opacity(0.75));
    return el;
  }

  commitCards() {
    const { root, on } = this;
    return this.cards ??= new CommitCards(args => exec("git", [...git.READ, ...args], { cwd: root, on }),
      sha => this.details.get(sha)?.files, "left_center", !on);
  }

  // `end`: "from" or "to" on the two rows of a comparison.
  graphRow(c, row, pills, t, end) {
    const work = c.sha === WORK;
    const selected = work ? this.sel?.kind === "work" : this.sel?.kind === "commit" && (this.sel.sha === c.sha || this.sel.other === c.sha);
    const runState = this.hub?.runs?.[c.sha]?.state;
    // The virtual list can size rows from their content. Pin them to its viewport so the
    // subject and ref labels can shrink around the lanes and trailing marks.
    const zoom = Number(settings()?.zoom) || 1;
    const wide = this.scroll?.viewport_size?.().width || (this.size?.width ?? 0) / zoom;
    const el = h_flex().w(wide > 0 ? wide : "auto").max_w_full().min_w(0).overflow_hidden().h(ROW).flex_none().pr(10).gap(5).items_center().text_size(FONT.body).when(selected, e => selectedRow(e, t))
      .child(this.cell(row, c, t, c.sha === this.status.oid));
    // Leave space for the subject even with several refs at the same commit.
    const shown = wide < 390 ? 1 : 2;
    if (pills.length) el.child(h_flex().flex_shrink(1).min_w(0).max_w("36%").gap(4).items_center().overflow_hidden()
      .children(pills.slice(0, shown).map(p => this.pill(p, t, this.color(t, row.color))))
      .when(pills.length > shown, e => e.child(div().flex_none().text_size(FONT.meta).text_color(t.dim).child("+" + (pills.length - shown)))));
    if (work) {
      const n = stands(this.status).changes;
      el.child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`Uncommitted changes (${n})`));
    } else {
      el.child(div().flex_1().min_w(0).truncate().text_color(c.parents.length > 1 ? t.muted : t.foreground).child(c.subject));
      // Which end of a comparison the row is: both are selected and look the same.
      if (end) el.child(div().flex_none().text_size(FONT.meta).text_color(t.accent).child(end));
      if (runState) el.child(div().flex_none().w(6).h(6).rounded(3).bg(checkColor(t, runState)));
      // The author, then the date in a column of its own width: the circles line up down
      // the list, whatever the dates are.
      if (wide >= 360) el.child(this.author(c.author, t));
      el.child(div().flex_none().min_w(AGO).flex().justify_end().text_size(FONT.meta).text_color(t.dim).child(git.ago(c.time)));
    }
    return el.id("git-commit-" + c.sha).cursor_pointer().when(!selected, e => e.hover(s => s.bg(t.hover)));
  }

  graph(t) {
    // A previous list can ask for its rows while a checkout jump loads a shorter history.
    // Its count, keys and lane geometry must all come from the same read.
    const commits = this.commits, rows = this.rows, pills = this.pills, n = commits.length, root = this.root, on = this.on;
    const pair = this.pair(), end = (sha) => (!pair ? null : sha === pair.from.sha ? "from" : sha === pair.to.sha ? "to" : null);
    if (!n) return div().flex_1().min_h(0).p(14).text_color(t.dim).child(this.error ?? this.graphError ?? (this.graphRequest || this.loading ? "Reading the repository…" : "No commits yet"));
    const cards = this.commitCards();
    return v_flex().flex_1().min_h(0)
      // The wheel near the end reads the next page; the "Load more" row is there as well.
      .child(cards.viewport(t, commits, this.scroll, ROW, cx => { if (this.nearEnd()) this.loadMore(cx); },
        { refs: row => pills.get(row.sha) })
        .id("git-graph-viewport")
        // A row's click says which row, not which keys were held: the press does, and it
        // comes here first (a row stops nothing). Kept for the click that follows it.
        .on_mouse_down("left", (e) => { this.adding = this.adds(e.modifiers); })
        .child(v_virtual_list("git-panel", n, ROW, (i) => commits[i].sha, (range) => {
          const out = [];
          for (let i = range.start; i < Math.min(n, range.end); i++) {
            const c = commits[i], refs = pills.get(c.sha) ?? [];
            out.push(this.graphRow(c, rows[i], refs, t, end(c.sha)));
          }
          return out;
        }).track_scroll(this.scroll).size_full()
          .on_item_click((sha, cx) => {
            const adding = this.adding;
            this.adding = false;
            if (root !== this.root || on !== this.on || !this.index.has(sha) && sha !== WORK) return;
            if (sha === WORK) { this.pick({ kind: "work" }); this.countLines(cx); }
            else if (adding) this.compare(sha);
            else this.pick({ kind: "commit", sha });
            cx.notify();
          })
          .on_item_secondary_click((sha) => {
            if (root !== this.root || on !== this.on) return;
            if (sha === WORK) return this.menu({ kind: "work", staged: this.status.staged.length, unstaged: this.status.unstaged.length });
            const c = this.commits[this.index.get(sha)];
            if (c) {
              const branches = (pills.get(sha) ?? []).filter(branchPill).map((p) => p.name);
              // The commit selected, when it is another one: the menu offers to compare the two.
              const selected = this.sel?.kind === "commit" && this.sel.sha !== sha && this.index.has(this.sel.sha) ? this.sel.sha : null;
              this.menu({ kind: "commit", sha, subject: c.subject, branches, selected, run: this.hub?.runs?.[sha] ?? null });
            }
          }))
        .child(Scrollbar.vertical("git-panel").viewport_from_layout().absolute().inset_0()))
      .when(this.more, (el) => el.child(h_flex().id("git-more").flex_none().h(26).px(12).items_center().border_t(1).border_color(t.border).text_size(FONT.label).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.loadMore(cx))
        .child(this.graphError ? "Could not load history · Retry" : `${this.page.items.length} commits shown · ${this.graphRequest ? "Loading more…" : "Load more"}`)));
  }

  // A small button with an icon: `o.label` beside it, `o.spin` while it runs.
  button(t, id, icon, tip, act, o = {}) {
    const off = Boolean(o.off || this.busy);
    return h_flex().id(id).flex_none().h(23).px(4).gap(4).items_center().rounded(4).text_size(FONT.label)
      .accessibility_label(tip).tooltip(tip).text_color(off ? t.dim : o.on ? t.accent : t.muted)
      .when(Boolean(o.on), e => e.bg(t.accent + "16"))
      .when(!off, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      // A button in a row: the click is not the row's too.
      .when(Boolean(act), el => el.on_click((_e, cx) => { cx.stop_propagation(); if (!off && this.settled()) act(cx); cx.notify(); }))
      .child(o.spin ? svg(CHROME("spinner")).size(13).flex_none().spin(900) : svg(icon).size(14).flex_none())
      .when(Boolean(o.label), (e) => e.child(div().child(o.label)));
  }

  welcome(t) {
    const { cwd, on } = this.where();
    const box = v_flex().id("git-welcome").w_full().min_w(0).px(20).pt(10).gap(12)
      .text_size(FONT.body).text_color(t.muted);
    if (!cwd) return box.child("Open a folder to use source control.");
    const current = this.context === this.key();
    if (current && this.error) return box.child(this.error);
    // Render a read-only preview. No controls, requests or drafts are bound
    // to the cached paths before the checkout is verified.
    const cached = current ? this.preview : null;
    if (cached?.inside) return box.child("Checking for a Git repository…");
    if (cached) {
      const branch = cached.branch ?? (cached.oid ? short(cached.oid) : "HEAD");
      const rows = v_flex().w_full().min_w(0).gap(5).text_size(FONT.body);
      rows.child(h_flex().gap(5).items_center().child(svg(CHROME("git-branch")).size(13))
        .child(div().truncate().child(branch)).child(div().text_color(t.dim).child("Changes " + cached.changes)));
      if (this.view === "graph") for (const c of cached.page?.items.slice(0, 9) ?? []) {
        rows.child(div().truncate().child(short(c.sha) + "  " + c.subject));
      }
      for (const f of cached.files) rows.child(div().truncate().child(f.mark + "  " + f.path));
      return box.child(rows);
    }
    if (!current || !this.noRepository) return box.child(this.choice[this.folder()] ? "Reading changes…" : "Checking for a Git repository…");

    const click = open => (_event, cx) => {
      cx.stop_propagation();
      if (!this.busy && this.settled() && this.context === this.key()) open();
    };
    return box.items_center()
      .child(div().w_full().child("This folder doesn’t have a Git repository. Initialize one to track changes."))
      .child(h_flex().id("init-repo").w_full().max_w(300).h(29).flex_none().px(8)
        .items_center().justify_center().rounded(4).font_medium().bg(t.solid).text_color(t.solid_foreground)
        .tooltip("Create a Git repository in " + cwd)
        .when(!this.busy, e => e.cursor_pointer().hover(s => s.opacity(0.9)))
        .when(Boolean(this.busy), e => e.opacity(0.6))
        .on_click(click(() => confirm("Initialize repository?", cwd, "Initialize", { root: cwd, on, op: "init" })))
        .child(div().truncate().child(this.busy === "init" ? "Initializing…" : "Initialize Repository")))
      .child(div().id("clone-repo").text_color(this.busy ? t.dim : t.accent)
        .tooltip("Clone into a new subfolder of " + cwd)
        .when(!this.busy, e => e.cursor_pointer().hover(s => s.underline()))
        .on_click(click(() => promptFor({ root: cwd, on, op: "clone" })))
        .child(this.busy === "clone" ? "Cloning…" : "Clone Repository…"));
  }

  head(t) {
    const st = this.status, h = this.current(), to = this.pushTarget(), count = stands(st).changes;
    const note = this.note;
    const folder = this.folder(), active = this.root ?? this.choice[folder] ?? this.preview?.root;
    const name = active ? base(active) : "";
    const survey = this.surveys.get(folder), repos = survey?.repos ?? [], many = Boolean(active || survey?.preview) && repos.length > 1;
    const states = many ? this.states(survey) : {}, strip = many && repos.length <= STRIP_MOST;
    const branch = st.branch ?? (st.oid ? `detached at ${short(st.oid)}` : this.root ? "no commits yet" : "");
    const narrow = this.panelWidth < 318;
    const tight = this.panelWidth < 260 && count > 9;
    const remote = Boolean(this.remoteNames.length || h?.upstream);
    const inline = this.bare && !h?.gone;
    const ahead = [st.behind && "↓" + st.behind, st.ahead && "↑" + st.ahead].filter(Boolean).join(" ");
    const picker = () => h_flex().id("git-branch-picker-button").min_w(0).h(24).px(4).gap(5).items_center().rounded(4)
      .when(inline, e => e.max_w("40%")).when(!inline, e => e.flex_1())
      .text_size(inline ? FONT.label : FONT.body).text_color(t.muted).tooltip(branch + " · Switch branch…").cursor_pointer()
      .hover(s => s.bg(t.hover)).on_click(() => this.branches())
      .child(svg(CHROME("git-branch")).size(14).flex_none())
      .child(div().min_w(0).truncate().text_ellipsis_middle().child(branch))
      .child(svg(CHROME("chevron-down")).size(10).flex_none())
      .when(Boolean(h?.gone), x => x.child(missingUpstreamBadge(t, h, FONT.meta)));
    const tab = (view, label) => {
      const on = this.view === view;
      return h_flex().id("git-view-" + view).relative().flex_none().items_center().h_full().px(tight ? 1 : narrow ? 3 : 8)
        .gap(tight ? 2 : 4).text_size(FONT.label).text_color(on ? t.foreground : t.muted).cursor_pointer()
        .when(on, e => e.font_semibold().child(div().absolute().bottom(0).left(2).right(2).h(2).rounded(1).bg(t.accent)))
        .when(!on, e => e.hover(s => s.text_color(t.foreground).bg(t.hover)))
        .on_click((_e, cx) => { this.setView(view, cx); cx.notify(); })
        .child(div().child(label))
        .when(view === "work" && count > 0, e => e.child(div().px(tight ? 2 : 4).rounded(9).text_size(FONT.meta)
          .bg(on ? t.accent + "1f" : t.raised).text_color(on ? t.accent : t.muted).child(String(count))));
    };
    const menu = () => this.menu({ kind: "repo", name });
    return v_flex().flex_none().when(!this.bare, e => e.border_b(1).border_color(t.border))
      .child(h_flex().id("git-head").h(32).flex_none().pl(9).pr(6).gap(2).items_center().on_mouse_down("right", menu)
        .child(h_flex().id("git-repo").flex_1().min_w(0).h(24).px(3).gap(7).items_center().rounded(4)
          .text_size(FONT.label).font_semibold().text_color(t.foreground)
          .when(Boolean(active), e => e.tooltip(many ? active + " · Switch repository" : active))
          .when(Boolean(many && this.root), e => e.cursor_pointer().hover(s => s.bg(t.hover))
            .on_click(() => this.menu({ kind: "repos", repos, base: survey.base, states })))
          .when(!inline, e => e.child(svg(ICON("repo")).size(15).flex_none().text_color(t.muted)))
          .child(div().min_w(0).truncate().child(name || "Source Control"))
          .when(Boolean(many && this.root), e => e.child(svg(CHROME("chevron-down")).size(11).flex_none().text_color(t.muted))))
        .when(Boolean(inline && this.root), e => e.child(picker()))
        .when(Boolean(inline && this.root && remote), e => e.child(this.button(t, "git-remote-tools", ICON("remote"),
          "Fetch, pull, push and sync" + (ahead ? " · " + ahead : ""), () => { this.remoteTools = !this.remoteTools; },
          { on: this.remoteTools || Boolean(ahead), label: ahead && ahead.length <= 5 && !narrow ? ahead : null })))
        .child(this.button(t, "git-refresh", ICON("fetch"), "Refresh", cx => this.rescan(cx), { spin: Boolean(this.loading) }))
        .when(Boolean(this.root), e => e.child(this.button(t, "git-more", ICON("more"), "More actions", menu))))
      .when(strip, e => e.child(h_flex().flex_wrap().px(10).pb(4).gap(4).children(repos.map((r, i) => this.chip(t, r, i, states[r.root])))))
      .when(Boolean(this.root && (!inline || remote && this.remoteTools)), e => e.child(h_flex().h(28).pl(9).pr(7).gap(3).items_center()
        .child(inline ? div().flex_1().min_w(0).truncate().text_size(FONT.meta).text_color(t.muted)
          .child(h?.upstream || to?.label || this.remoteNames[0]) : picker())
        .child(this.button(t, "git-fetch", ICON("remote"), "Fetch all remotes", cx => this.ask({ op: "fetch" }, cx),
          { off: !this.remoteNames.length, spin: this.busy === "fetch" }))
        .child(this.button(t, "git-pull", ICON("down"), "Pull (fast-forward only)", cx => this.pull(cx),
          { off: !h?.upstream || h.gone, label: st.behind ? String(st.behind) : null, spin: this.busy === "pull" }))
        .child(this.button(t, "git-push", ICON("up"), to?.track ? "Publish Branch…" : "Push", cx => to?.track ? this.sync(cx) : this.push(cx),
          { off: !to, label: st.ahead ? String(st.ahead) : null, spin: this.busy === "push" }))
        .child(this.button(t, "git-sync", ICON("sync"), to?.track ? "Publish Branch…" : "Sync Changes…", cx => this.sync(cx),
          { off: !to, spin: this.busy === "sync" }))))
      .when(Boolean(this.root), e => e.child(h_flex().h(33).px(tight ? 2 : narrow ? 4 : 6).gap(1).items_center().border_b(1).border_color(t.border)
        .child(tab("work", "Changes")).child(tab("graph", "Graph")).child(tab("refs", "Refs"))
        .child(div().flex_1())
        .when(this.view === "work", row => row.children(this.fileActions(t)))
        .when(this.view !== "work", row => row.child(this.button(t, "scm-expand", CHROME("panel-right"),
          "Open full commit graph", () => this.review("graph"))))))
      .when(Boolean(this.state), e => e.child(h_flex().px(8).py(4).gap(4).items_center().text_size(FONT.meta).bg(t.blocked + "20")
        .child(div().flex_1().min_w(0).truncate().child(this.state + " in progress"))
        .when(Boolean(progress[this.state]), row => row
          .child(this.button(t, "git-continue", CHROME("check"), "Continue", cx => this.ask({ op: "continue", operation: this.state }, cx),
            { label: "Continue", off: fileCounts(st).conflict }))
          .when(this.state !== "Merge", e => e.child(this.button(t, "git-skip", CHROME("chevron-right"), "Skip this commit", () =>
            confirm("Skip this commit?", "Skip the current commit and discard its conflict resolution edits.", "Skip",
              { root: this.root, on: this.on, op: "skip", operation: this.state, expect: this.expected() }), { label: "Skip" })))
          .child(this.button(t, "git-abort", CHROME("x"), "Abort operation", () =>
            confirm("Abort " + this.state + "?", "This abandons the operation and any conflict resolution edits.", "Abort",
              { root: this.root, on: this.on, op: "abort", operation: this.state, expect: this.expected() }), { label: "Abort" })))))
      .when(Boolean(note), (e) => e.child(h_flex().id("git-note").px(14).py(5).gap(8).items_start().text_size(FONT.label)
        .text_color(note.error ? t.ansi1 : t.muted)
        .child(v_flex().flex_1().min_w(0).child(note.error ?? note.text ?? "")
          .when(Boolean(note.checkout), (x) => x.child(this.button(t, "git-note-checkout", ICON("open"), `Find an open terminal on ${note.checkout}`,
            (cx) => { if (this.note === note) this.ask({ op: "open-checkout", branch: note.checkout }, cx); }, { label: "Go to Open Checkout" })))
          .when(Boolean(note.refresh), (x) => x.child(this.button(t, "git-note-refresh", ICON("fetch"), "Reload this repository",
            (cx) => { if (this.note === note) { this.note = null; this.refresh(cx); } }, { label: "Refresh" })))
          .when(Boolean(note.writer && note.error), (x) => x.child(this.button(t, "git-note-writer", ICON("write"), "Choose commit-message writer",
            () => this.chooseWriter(), { label: "Choose writer…" }))))
        .when(Boolean(note.error), (x) => x.child(div().id("git-note-x").flex_none().cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.note = null; cx.notify(); }).child("✕")))));
  }

  // One of the folder's repositories in the strip: its name, a dot when it has changes, and
  // how far it is ahead of its upstream and behind it. A click shows it.
  chip(t, r, i, st) {
    const shown = r.root === (this.root ?? this.choice[this.folder()]);
    const tip = [r.root, st?.branch ? `on ${st.branch}` : null, st ? (st.changes ? `${st.changes} changed` : "nothing to commit") : null].filter(Boolean).join(" · ");
    return h_flex().id(`git-chip-${i}`).flex_none().max_w(170).h(22).px(7).gap(4).items_center().rounded(6).text_size(FONT.label).cursor_pointer().tooltip(tip)
      .when(shown, e => e.bg(t.accent + "1f").text_color(t.accent))
      .when(!shown, (e) => e.text_color(t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { if (!shown) { this.choose(r.root); this.refresh(cx); } cx.notify(); })
      .child(div().min_w(0).truncate().child(base(r.root)))
      .when(Boolean(st?.changes), (e) => e.child(div().flex_none().w(6).h(6).rounded(3).bg(t.blocked)))
      .when(Boolean(st?.ahead), (e) => e.child(div().flex_none().text_size(FONT.meta).text_color(t.dim).child(`↑${st.ahead}`)))
      .when(Boolean(st?.behind), (e) => e.child(div().flex_none().text_size(FONT.meta).text_color(t.dim).child(`↓${st.behind}`)));
  }

  // A heading of the Refs view: a line above every one but the first, then what the section
  // is and how many it has. A click folds it, but not while a filter holds every section open.
  section(t, s, first, filtering) {
    const count = s.count === s.total ? String(s.total) : `${s.count} of ${s.total}`;
    const head = h_flex().id(`git-sec-${s.name}`).h(ROW).pl(8).pr(2).gap(6).items_center().rounded(6).text_size(FONT.meta).text_color(t.muted)
      .when(!filtering, (e) => e.cursor_pointer().hover((x) => x.text_color(t.foreground)).on_click((_e, cx) => { this.fold(s.name); cx.notify(); }))
      .child(svg(CHROME(s.open ? "chevron-down" : "chevron-right")).size(11).flex_none().text_color(t.dim))
      .child(div().flex_none().font_semibold().text_size(FONT.label).child(s.label))
      // A remote's name as it is written: names differ by their case.
      .when(Boolean(s.title), (e) => e.child(div().flex_shrink(1).min_w(0).truncate().text_size(FONT.label).child(s.title)))
      .child(div().flex_none().text_color(t.git_secondary ?? t.dim).child(count))
      .child(div().flex_1());
    if (s.kind === "heads" && this.status.oid) {
      head.child(this.button(t, "git-new-branch", CHROME("plus"), "New branch from the current commit…", () => this.name({ what: "branch", at: this.status.oid, go: true })));
    }
    return v_flex().flex_none().when(!first, (e) => e.mt(6).pt(6).border_t(1).border_color(t.border)).child(head);
  }

  // One line of the Refs view: an icon, a name, what is said of it in a dimmer hand, and its
  // marks. `o.keep` stays while the pointer is on the row; `o.after` gives way to `o.acts()`,
  // the row's buttons. `flex_none()`: a row that clips its text has no least height, and
  // without it a long list was squeezed into the room there was, with nothing to scroll.
  line(t, id, o) {
    const hot = this.hot === id && Boolean(o.acts);
    return h_flex().id(id).flex_none().w_full().min_w(0).overflow_hidden().h(ROW).pl(12).pr(4).gap(6).items_center().rounded(5).cursor_pointer()
      .tooltip(o.name)
      .when(Boolean(o.selected), e => selectedRow(e, t)).when(!o.selected, e => e.hover(s => s.bg(t.hover)))
      .on_click((e, cx) => { (e.click_count > 1 && o.twice ? o.twice : o.click)?.(cx); cx.notify(); })
      .on_mouse_down("right", () => o.menu?.())
      .on_hover((hovered, cx) => { if (hovered) this.hot = id; else if (this.hot === id) this.hot = null; cx.notify(); })
      .child(svg(o.icon).size(12).flex_none().text_color(o.tint ?? t.dim))
      .child(div().flex_shrink(1).min_w(0).truncate().text_ellipsis_middle().text_size(FONT.body).when(Boolean(o.strong), (e) => e.font_medium()).child(o.name))
      .child(div().flex_1().min_w(0).truncate().text_size(FONT.meta).text_color(t.git_secondary ?? t.dim).child(o.sub ?? ""))
      .children(o.keep ?? [])
      .child(h_flex().flex_none().w(o.actionWidth ?? ACTS).items_center().justify_end().gap(4)
        .children(hot ? o.acts() : o.after ?? []));
  }

  // A pull request's number, with the state of its checks.
  pr(t, pr) {
    return h_flex().flex_none().gap(3).items_center().text_size(FONT.meta).text_color(pr.draft ? t.dim : t.muted)
      .when(Boolean(pr.failure), (el) => el.id(`ci-pr-${pr.number}`).cursor_pointer()
        .tooltip(pr.failure.id ? "Show failed step" : "Open failed check")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.ask({ op: "failure", run: { ...pr.failure, url: pr.failure.url || pr.url } }, cx); }))
      .child(div().child(`#${pr.number}`))
      .when(Boolean(pr.checks), (e) => e.child(div().w(6).h(6).rounded(3).bg(checkColor(t, pr.checks))));
  }

  // The Refs view's filter: it stays above the list, which scrolls under it.
  finder(t) {
    return h_flex().flex_none().px(10).pt(8).pb(5)
      .child(h_flex().id("git-find").flex_1().min_w(0).h(28).pl(8).pr(2).gap(6).items_center().rounded(5).bg(t.background).border_1().border_color(this.finding ? t.accent : t.border).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(svg(CHROME("search")).size(13).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).child(Input.new(this.find).w_full().text_size(FONT.body).text_color(t.foreground)))
        .when(Boolean(this.query), (e) => e.child(this.button(t, "git-find-clear", CHROME("x"), "Clear the filter", () => this.filter("")))));
  }

  // The dialog that names a new branch or tag (naming.js).
  name(n) {
    openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 214, props: { naming: { root: this.root, on: this.on, ...n } } });
  }

  refs(t) {
    const st = this.status, filtering = Boolean(this.query.trim());
    const list = sections(
      { heads: this.heads, remotes: this.remotes, remoteNames: this.remoteNames, tags: this.tags, stashes: this.stashes, branch: st.branch, head: st.oid, merged: this.merged },
      { query: this.query, folded: this.folded, all: this.all });
    const zoom = Number(settings()?.zoom) || 1, wide = (this.size?.width ?? 0) / zoom;
    const small = (text, color, tip) => { const el = div().flex_none().text_size(FONT.meta).text_color(color ?? t.dim).child(text); return tip ? el.tooltip(tip) : el; };
    // The date in a column of its own width, as in the graph: the marks before it line up.
    const ago = (time) => div().flex_none().min_w(AGO).flex().justify_end().text_size(FONT.meta).text_color(t.dim).child(git.ago(time));
    // What is said after a name is left out where only a few letters of it would fit: with the
    // row's marks, and with its buttons while the pointer is on it. Widths are guessed from
    // the number of letters: `marks` is the text of what follows, `kept` of what stays.
    const width = (texts) => texts.reduce((n, m) => n + m.length * 6.4 + 7, 0);
    const sub = (text, name, marks = [], kept = []) => {
      const room = wide - 64 - name.length * 7.6 - width(kept) - Math.max(ACTS, AGO + width(marks));
      // A short one is said whole or not at all; of a long one, a good part or nothing.
      return text && room >= Math.min(100, text.length * 6.4 + 4) ? text : "";
    };
    const selected = (sha) => this.sel?.kind === "commit" && (this.sel.sha === sha || this.sel.other === sha);
    const more = (id, menu) => this.button(t, `${id}-more`, ICON("more"), "More actions", () => menu());
    const out = [];
    list.forEach((s, i) => {
      out.push(this.section(t, s, i === 0, filtering));
      for (const row of s.rows) {
        const id = `git-${row.key}`;
        if (s.kind === "heads") {
          const h = row.item, pr = this.pullOf(h), tip = [[`refs/heads/${h.name}`, h.sha]];
          const marks = [], after = [];
          const mark = (text, el) => { marks.push(text); after.push(el); };
          if (row.merged) mark("merged", small("merged", t.dim, `Its commits are all in ${st.branch ?? "the commit checked out"}`));
          if (h.gone) mark("Upstream missing", missingUpstreamBadge(t, h, FONT.meta));
          else if (!h.upstream && !row.merged) mark("local", small("local", t.dim, "It has no upstream branch"));
          if (h.ahead) mark(`↑${h.ahead}`, small(`↑${h.ahead}`, t.muted));
          if (h.behind) mark(`↓${h.behind}`, small(`↓${h.behind}`, t.muted));
          after.push(ago(h.time));
          const menu = () => this.menu({ kind: "branch", ...h, pr: pr ?? null });
          const to = (cx) => this.ask({ op: "switch", branch: h.name, expect: { refs: tip } }, cx);
          out.push(this.line(t, id, {
            icon: CHROME(row.current ? "check" : "git-branch"), tint: row.current ? t.accent : null, name: h.name, strong: row.current, selected: selected(h.sha),
            sub: sub(h.subject, h.name, marks, pr ? [`#${pr.number} `] : []), keep: pr ? [this.pr(t, pr)] : [], after,
            actionWidth: Math.max(ACTS, AGO + width(marks)),
            click: () => this.go(h.sha), twice: row.current ? null : to, menu,
            acts: () => [
              ...(row.current ? [] : [h.checkedOut
                ? this.button(t, `${id}-open`, ICON("open"), "Go to the checkout that has it open", (cx) => this.ask({ op: "open-checkout", branch: h.name }, cx), { label: "Go to" })
                : this.button(t, `${id}-switch`, CHROME("check"), `Switch to ${h.name}`, to, { label: "Switch" })]),
              more(id, menu)],
          }));
        } else if (s.kind === "remote") {
          const r = row.item;
          const menu = () => this.menu({ kind: "remote", name: r.name, sha: r.sha, remote: r.remote, short: r.branch, local: row.local });
          out.push(this.line(t, id, {
            icon: ICON("remote"), name: r.branch, selected: selected(r.sha), sub: sub(r.subject, r.branch), after: [ago(r.time)],
            click: () => this.go(r.sha), menu,
            acts: () => {
              // As the branch picker switches to one (`pickBranch()`): to the local branch that
              // tracks this very ref, or to a new one; a local branch of that name tracking
              // something else is said, not switched to. Checked against the tip that was shown.
              const ref = `refs/remotes/${r.name}`;
              const tracking = this.heads.find((h) => h.upstream === r.name && h.name === r.branch) ?? this.heads.find((h) => h.upstream === r.name);
              const to = (cx) => this.ask({ op: "pick-branch", row: { ...r, ref, remote: true }, expect: { branch: st.branch, refs: [[ref, r.sha]] } }, cx);
              // Its local branch is the one checked out: there is nowhere to switch to.
              return [...(tracking && tracking.name === st.branch ? [] : [this.button(t, `${id}-switch`, CHROME("check"), tracking ? `Switch to ${tracking.name}` : `Switch to it as ${r.branch}`, to, { label: "Switch" })]), more(id, menu)];
            },
          }));
        } else if (s.kind === "tags") {
          const tag = row.item, release = this.hub?.releases?.[tag.name];
          const after = [];
          if (release) after.push(small(release.draft ? "draft" : release.pre ? "pre-release" : release.latest ? "latest release" : "release", release.latest ? t.ansi2 : t.muted));
          after.push(ago(tag.time));
          const menu = () => this.menu({ kind: "tag", name: tag.name, sha: tag.sha, release: release ?? null });
          out.push(this.line(t, id, {
            icon: ICON("tag"), name: tag.name, selected: selected(tag.sha), after, actionWidth: release ? 134 : 52,
            click: () => this.go(tag.sha), menu,
            acts: () => [this.button(t, `${id}-show`, ICON("graph"), "Show in Graph", cx => this.go(tag.sha, true, cx)), more(id, menu)],
          }));
        } else {
          const x = row.item, same = { refs: [[x.ref, x.sha]] }, on = this.sel?.kind === "stash" && this.sel.sha === x.sha;
          const menu = () => this.menu({ kind: "stash", ref: x.ref, sha: x.sha, subject: x.subject });
          out.push(this.line(t, id, {
            icon: ICON("stash"), name: row.text || x.ref, selected: on, sub: sub(row.note, row.text || x.ref), after: [ago(x.time)],
            // Its files are in the lower half, which is there only for a stash: a second click
            // puts it away again.
            click: () => { if (on) this.unpick(); else { this.shifted = Date.now(); this.pick({ kind: "stash", sha: x.sha }); } },
            twice: () => {}, menu,
            acts: () => [this.button(t, `${id}-apply`, ICON("down"), "Apply, and keep the stash", (cx) => this.ask({ op: "stash-apply", ref: x.ref, expect: same }, cx), { label: "Apply" }), more(id, menu)],
          }));
        }
      }
      if (s.more) out.push(div().id(`git-all-${s.name}`).flex_none().h(24).pl(46).flex().items_center().text_size(FONT.label).text_color(t.dim).cursor_pointer().hover((x) => x.text_color(t.foreground))
        .on_click((_e, cx) => { this.all[s.name] = true; cx.notify(); }).child(`Show all ${s.count}`));
    });
    if (!list.length) out.push(div().flex_none().px(8).py(10).text_size(FONT.label).text_color(t.dim)
      .child(filtering ? `No branch, tag or stash matches “${this.query.trim()}”` : this.loading ? "Reading the repository…" : "No branches yet"));
    // The mouse's back button goes back to the graph.
    return v_flex().id("git-refs-view").flex_1().min_h(0)
      .on_mouse_down("back", (_e, cx) => { this.setView("graph", cx); cx.notify(); })
      .child(this.finder(t))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("git-refs").absolute().inset_0().overflow_y_scroll().px(6).pb(6).children(out))
        .child(Scrollbar.vertical("git-refs").absolute().inset_0()));
  }

  // The list handles clicks. Virtual rows hold no event handlers or retained state.
  file(t, id, f, wide) {
    const counts = Boolean(f.add || f.del);
    const width = counts ? Math.max(24, (String(f.add || 0).length + String(f.del || 0).length + 3) * 8) : 24;
    return h_flex().id(id).w(wide).max_w_full().min_w(0).h(ROW).flex_none().px(8).gap(6).items_center().rounded(5)
      .cursor_pointer().tooltip(f.path).hover(s => s.bg(t.hover))
      .child(div().w(13).text_center().flex_none().text_size(FONT.meta).text_color(markColor(t, f.mark)).child(f.mark))
      .child(fileLabel(t, f.path, { size: FONT.body, sidebar: true }))
      .when(counts, el => el.child(h_flex().w(width).flex_none().justify_end().items_center()
        .child(lineCounts(t, f, FONT.meta))));
  }

  heading(t, label, after) {
    return h_flex().h(24).flex_none().px(8).gap(6).items_center().text_size(FONT.label).text_color(t.dim).child(div().flex_1().child(label)).children(after ?? []);
  }

  fileActions(t) {
    const st = this.status, { conflict } = fileCounts(st);
    const actions = [
      this.button(t, "scm-folders", CHROME(this.folders ? "files" : "folder"), this.folders ? "View as List" : "Group by Folder", () => {
        this.folders = !this.folders;
        this.selection = null;
        this.remember("folders", String(this.folders));
      }, { on: this.folders }),
      this.button(t, "scm-filter", CHROME("search"), "Filter changed files", cx => {
        this.selection = null;
        this.filtering = !this.filtering;
        if (this.filtering) cx.timer.after(20, () => this.fileFilter.focus());
      }, { on: this.filtering }),
    ];
    // Stash also lives in the repository menu on narrow panels.
    if (this.panelWidth >= 318) actions.push(this.button(t, "scm-stash", ICON("stash"), "Stash Changes…", () =>
      promptFor({ root: this.root, on: this.on, op: "stash", expect: this.expected() }),
      { off: !(st.staged.length || st.unstaged.length) || conflict || Boolean(this.state) }));
    actions.push(this.button(t, "stage-all", CHROME("plus"), "Stage All Changes",
      cx => this.ask({ op: "stage" }, cx), { off: !st.unstaged.length || conflict }));
    return actions;
  }

  // Keep the draft independent of filtering, scrolling and staging.
  composer(t, total) {
    const st = this.status;
    const canCommit = Boolean(total && this.message.trim() && !this.busy);
    const to = this.pushTarget();
    const sync = !total && !this.message.trim() && to && (st.ahead || st.behind || to.track);
    const enabled = canCommit || (sync && !this.busy);
    const action = sync ? to.track ? "Publish Branch" : "Sync Changes   ↓ " + st.behind + "   ↑ " + st.ahead
      : st.staged.length ? "Commit Staged (" + st.staged.length + ")" : total ? "Commit All…" : "Commit";
    const isSync = sync && !to.track;
    const bg = !enabled ? t.raised : isSync ? t.accent + "24" : t.accent;
    const ink = !enabled ? t.dim : isSync ? t.muted : t.accent_foreground;
    const hoverEnabled = s => isSync ? s.bg(t.accent + "38").text_color(t.foreground) : s.opacity(0.88);
    return v_flex().id("scm-composer").px(10).py(6).gap(6).flex_none().border_t(1).border_color(t.border)
      .child(h_flex().id("git-message").min_w(0).min_h(32).pl(9).pr(5).py(4).items_start().rounded(5).border_1()
        .bg(t.background).border_color(this.typing ? t.accent : t.border).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_key_down((e, cx) => {
          if (e.key === "enter" && (e.modifiers?.control || e.modifiers?.platform)) {
            if (!e.is_held) this.commit(cx);
            cx.stop_propagation(); cx.notify();
          }
        })
        .child(div().flex_1().min_w(0).child(Textarea.new(this.input).w_full().text_size(FONT.body).line_height("20px").text_color(t.foreground)))
        .child(this.button(t, "generate", ICON("write"), "Generate Commit Message…", cx => this.generate(cx),
          { spin: Boolean(this.writing), off: !total || Boolean(this.writing) })))
      .when(Boolean(this.drafts.get(this.draftKey)?.suggestion), e => e.child(this.button(t, "suggestion", ICON("write"), "Replace the current draft",
        () => this.useGenerated(), { label: "Use generated message" })))
      .child(h_flex().h(28).items_stretch().gap(1)
        .child(h_flex().id("git-commit").flex_1().min_w(0).items_center().justify_center().gap(6).rounded_l(5)
          .bg(bg).text_color(ink).text_size(FONT.body).font_medium()
          .when(Boolean(enabled), el => el.cursor_pointer().hover(hoverEnabled))
          .tooltip(sync ? action : "Commit (Ctrl+Enter)")
          .on_click((_, cx) => { if (enabled) { if (sync) this.sync(cx); else this.commit(cx); cx.notify(); } })
          .child(svg(sync ? ICON("sync") : CHROME("check")).size(14))
          .child(div().truncate().child(this.busy === "commit" ? "Committing…" : action)))
        .child(h_flex().id("commit-choices").w(29).items_center().justify_center().rounded_r(5).cursor_pointer()
          .bg(bg).text_color(enabled ? ink : t.muted)
          .hover(enabled ? hoverEnabled : s => s.bg(t.hover)).tooltip("More commit actions")
          .on_click(() => this.menu({ kind: "commit-actions" })).child(svg(CHROME("chevron-down")).size(13))));
  }

  // Build a flat index once per status, filter or fold change. Keep complete
  // group order for Shift-click, even when the anchor is far off screen.
  workRows(query) {
    const snapshot = fileCounts(this.status), cached = this.workIndex;
    if (cached?.snapshot === snapshot && cached.query === query && cached.folders === this.folders &&
        cached.stats === this.stats) return cached;
    if (cached && cached.query !== query) {
      this.workScroll.scroll_to_item(0);
      this.compactScroll.scroll_to_item(0);
    }
    const rows = [], locations = new Map();
    for (const { id, label, files } of groups(this.status)) {
      const filtered = query ? files.filter(f => f.path.toLowerCase().includes(query)) : files;
      if (!filtered.length) continue;
      const staged = id === "staged", merge = id === "merge";
      const group = staged ? "staged" : "unstaged", totals = { add: 0, del: 0 };
      const section = { id, label, filtered, staged, merge, group, totals, visible: this.folders ? [] : filtered };
      const folded = !query && this.collapsed.has(id);
      rows.push({ key: "scm-group-" + id, section, folded });
      for (const f of filtered) {
        if (!this.folders) {
          const name = base(f.path);
          locations.set(name, locations.has(name) && locations.get(name) !== f.path ? null : f.path);
        }
        const stat = !merge && id !== "untracked" && this.stats[group][f.path];
        if (stat) { totals.add += stat.add; totals.del += stat.del; }
      }
      if (folded) continue;
      for (const [dir, list] of this.folders ? byFolder(filtered) : [["", filtered]]) {
        if (dir) {
          const folder = id + "/" + dir, closed = !query && this.foldedFolders.has(folder);
          rows.push({ key: "scm-dir-" + folder, section, folder, dir, list, folded: closed });
          if (closed) continue;
        }
        for (const file of list) {
          if (this.folders) section.visible.push(file);
          rows.push({ key: id + "/" + file.path, section, dir, file });
        }
      }
    }
    return this.workIndex = { snapshot, query, folders: this.folders, stats: this.stats, rows, locations };
  }

  workRow(t, row, index, width) {
    const { key, section, dir, list, file, folded, folder } = row;
    const { id, label, filtered, staged, merge, group, totals } = section;
    const picked = this.selection?.id === id ? this.selection.paths : null;
    const count = picked?.size ?? 0, hot = this.hot === key;
    const sign = CHROME(staged ? "minus" : "plus");
    const button = (id, icon, tip) => this.button(t, id, icon, tip, null).w(ACTION_WIDTH);
    const el = h_flex().w(width).max_w_full().min_w(0).h(ROW).flex_none().items_center().cursor_pointer();
    if (folder) return el.id(key).pl(15).pr(9).gap(6).hover(s => s.bg(t.hover)).tooltip(dir)
      .child(svg(CHROME(folded ? "chevron-right" : "chevron-down")).size(11).text_color(t.dim))
      .child(svg(CHROME("folder")).size(14).text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_ellipsis_start().text_size(FONT.label).text_color(t.muted).child(dir))
      .when(!merge, e => e.child(button("dir-action-" + folder, sign, staged ? "Unstage listed files" : "Stage listed files")))
      .child(div().flex_none().w(countWidth(list)).text_size(FONT.meta).text_color(t.git_secondary ?? t.dim).child(String(list.length)));
    if (!file) {
      const name = { staged: "Staged", unstaged: "Unstaged", untracked: "Untracked", merge: "Conflicts" }[id] ?? label;
      return el.id(key).pl(9).pr(10).gap(6).hover(s => s.bg(t.hover))
        .child(svg(CHROME(folded ? "chevron-right" : "chevron-down")).size(12).flex_none().text_color(t.muted))
        .child(div().min_w(0).truncate().font_semibold().text_size(FONT.label).text_color(merge ? t.ansi1 : t.muted).child(name))
        .child(div().text_color(t.git_secondary ?? t.dim).text_size(FONT.meta).child(String(filtered.length)))
        .when(!folded && count > 1, e => e.child(div().min_w(0).truncate().text_color(t.accent).text_size(FONT.meta).child(count + " selected")))
        .child(div().flex_1())
        .when(hot && !merge, e => e.child(button("group-act-" + id, sign, (staged ? "Unstage" : "Stage") + " all listed files")))
        .when(hot, e => e.child(button("work-actions-" + id, ICON("more"), "File actions")))
        .when(!hot && count < 2 && Boolean(totals.add || totals.del), e => e.child(lineCounts(t, totals, FONT.meta)));
    }
    const chosen = picked?.has(file.path), actions = hot || Boolean(chosen && count === 1);
    const { add = 0, del = 0 } = index.stats[group][file.path] ?? {};
    const icon = fileIcon(this.fileIcons, file.path, { light: isLight(t.background) });
    const tip = file.path + (add || del ? "   +" + add + "  −" + del : "");
    const counts = this.panelWidth >= 400 && Boolean(add || del);
    const slot = Math.max(merge ? 104 : 46, counts ? (String(add).length + String(del).length + 3) * 8 : 0);
    return el.id("scm-file-" + key).pl(dir ? 31 : 8).pr(6).gap(5).rounded(5).tooltip(tip)
      .when(Boolean(chosen), e => selectedRow(e, t))
      .when(!chosen, e => e.hover(s => s.bg(t.hover)))
      .child(icon ? image(icon).size(15).flex_none() : svg(CHROME("file-text")).size(15).flex_none().text_color(t.muted))
      .child(fileLabel(t, file.path, { grouped: Boolean(dir), size: FONT.body, sidebar: true,
        duplicate: index.locations.get(base(file.path)) === null }))
      .child(h_flex().flex_none().w(slot).gap(1).items_center().justify_end()
        .when(!actions && !merge && counts, e => e.child(lineCounts(t, { add, del }, FONT.meta)))
        .when(merge, e => e.child(this.button(t, "resolve-" + key, ICON("edit"), "Merge Editor", null, { label: "Resolve" })))
        .when(actions && !merge, e => e.child(button("stage-" + key, sign,
          (staged ? "Unstage " : "Stage ") + (chosen && count > 1 ? count + " selected files" : "Changes"))))
        .when(actions || merge, e => e.child(button("more-" + key, ICON("more"), "File actions"))))
      .child(div().w(13).flex_none().text_center().text_size(FONT.meta).font_medium().text_color(markColor(t, file.mark)).child(file.mark));
  }

  workMenu({ section, file, folder }) {
    if (folder) return;
    if (!file) return this.menu({ kind: "work" });
    const { staged, unstaged } = this.status;
    this.menu({ kind: "file", path: file.path, mark: file.mark, staged: section.staged, work: true,
      both: staged.some(f => f.path === file.path) && unstaged.some(f => f.path === file.path) });
  }

  // The native list reports the pressed key but not modifiers, click count
  // or which button was under the pointer. Capture those on the parent.
  workAction(row, right) {
    const { key, section, file, folder, list } = row;
    const within = offset => right >= offset && right < offset + ACTION_WIDTH;
    if (folder) return !section.merge && within(9 + countWidth(list) + 6) ? "stage" : null;
    const picked = this.selection?.id === section.id ? this.selection.paths : null;
    const single = file && picked?.size === 1 && picked.has(file.path);
    if (!single && this.hot !== key && !(file && section.merge)) return null;
    const edge = file ? 6 + 13 + 5 : 10;
    if (within(edge)) return "menu";
    if (!section.merge && within(edge + ACTION_WIDTH + (file ? 1 : 6))) return "stage";
    return null;
  }

  activateWork(row, press, cx) {
    const { section, file, folder, list, folded } = row;
    const { id, staged, merge, group, visible, filtered } = section;
    if (press?.action) {
      if (this.busy) return;
      if (press.action === "menu") return this.workMenu(row);
      const chosen = this.selection?.id === id && this.selection.paths.has(file?.path);
      const paths = !file ? (list ?? filtered).map(f => f.path) : chosen
        ? visible.filter(f => this.selection.paths.has(f.path)).map(f => f.path) : [file.path];
      this.ask({ op: staged ? "unstage" : "stage", paths }, cx);
    } else if (!file) {
      if (this.workIndex.query) return;
      const set = folder ? this.foldedFolders : this.collapsed;
      if (folded) set.delete(folder ?? id); else set.add(folder ?? id);
      if (folder) this.selection = null;
      this.workIndex = null;
    } else {
      const modifiers = press?.modifiers;
      this.selection = selectFiles(this.selection, id, visible, file.path, modifiers);
      if (merge) this.resolve(file.path);
      else if (!modifiers?.control && !modifiers?.platform && !modifiers?.shift) {
        if (press?.click_count === 2 && file.mark !== "D") this.edit(file.path);
        else this.review("work", file.path, group);
      }
    }
  }

  workList(t, index, compact) {
    const { rows } = index, scroll = compact ? this.compactScroll : this.workScroll;
    const width = this.panelWidth - (this.bare ? 10 : 12);
    const zoom = Number(settings()?.zoom) || 1;
    const current = () => this.workIndex === index && fileCounts(this.status) === index.snapshot &&
      this.context === this.key() && (compact ? this.view === "graph" && this.sel?.kind === "work" : this.view === "work");
    // Use the measured pitch to avoid accumulated pixel rounding at fractional zoom.
    const hit = e => {
      if (!e.local_position) return;
      const height = scroll.content_size().height;
      const pitch = height > scroll.viewport_size().height && Math.abs(height / rows.length - ROW) <= 1
        ? height / rows.length : Math.round(ROW * zoom) / zoom;
      return rows[Math.floor((scroll.offset().y + e.local_position.y / zoom) / pitch)];
    };
    const action = (row, e) => row && e.bounds ? this.workAction(row, (e.bounds.width - e.local_position.x) / zoom) : null;
    const hover = (e, cx) => {
      this.workWheel?.cancel();
      this.workWheel = null;
      const row = e && hit(e), key = row?.key;
      // A horizontal drag can still end on the same native item. Moving
      // off the initial button must not stage that row or the entire group.
      const press = this.workPress;
      if (press?.action && (row !== press.row || action(row, e) !== press.action)) press.cancelled = true;
      if (this.hot !== key) { this.hot = key; cx.notify(); }
    };
    const list = v_virtual_list("git-work", rows.length, ROW, i => rows[i].key, range =>
      rows.slice(range.start, range.end).map(row => this.workRow(t, row, index, width)))
      .track_scroll(scroll).size_full()
      .on_item_click((key, cx) => {
        const press = this.workPress;
        this.workPress = null;
        if (!current() || !this.settled()) return;
        if (press && (press.cancelled || press.index !== index || press.row?.key !== key)) return;
        const row = press ? press.row : rows.find(r => r.key === key);
        if (!row) return;
        this.activateWork(row, press, cx);
        cx.notify();
      })
      .on_item_secondary_click(key => {
        if (!current()) return;
        const row = rows.find(r => r.key === key);
        if (row) this.workMenu(row);
      });
    return div().id("git-work-viewport").absolute().left(5).right(5).top(4).bottom(8)
      .on_mouse_move(hover)
      .on_hover((over, cx) => { if (!over) hover(null, cx); })
      .on_scroll_wheel((e, cx) => {
        // The offset can update one layout after the wheel event.
        this.workPointer = e;
        this.workWheel ??= cx.timer.after(16, cx => {
          this.workWheel = null;
          if (current()) hover(this.workPointer, cx);
        });
      })
      .on_mouse_down("left", e => {
        const row = hit(e);
        this.workPress = { index, row, modifiers: e.modifiers, click_count: e.click_count, action: action(row, e) };
      })
      .child(list).child(Scrollbar.vertical("git-work").viewport_from_layout().absolute().inset_0());
  }

  // The working tree and graph share a draft, but each list has its own viewport.
  work(t) {
    const { total, conflict } = fileCounts(this.status);
    const query = this.filtering ? this.fileFilter.value().toLowerCase().trim() : "";
    const compact = this.view !== "work", index = this.workRows(query);
    const content = index.rows.length ? this.workList(t, index, compact) : v_flex().px(14).py(20).gap(5).items_center()
      .child(svg(CHROME(total ? "search" : "circle-check")).size(20).text_color(total ? t.dim : t.done))
      .child(div().text_size(FONT.label).text_color(t.muted).child(total ? "No matching files" : "Working tree clean"));
    const box = v_flex().size_full().min_h(0).min_w(0);
    if (compact) box.child(h_flex().h(28).px(9).gap(2).flex_none().items_center()
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(FONT.label).text_color(t.muted).child("Changes"))
      .children(this.fileActions(t)));
    if (this.filtering) box.child(Input.new(this.fileFilter).text_size(FONT.body).mx(9).mt(6).h(28).px(8).rounded(4).border_1().border_color(t.accent).bg(t.background));
    box.child(div().flex_1().min_h(0).relative().child(content));
    // Leave room for the file list below the graph when the divider is low.
    if (!this.state && !conflict) {
      if (compact && this.detailHeight < 240) {
        box.child(this.button(t, "open-composer", CHROME("check"), "Open Changes to commit",
          cx => this.setView("work", cx), { label: "Commit…" }));
      } else box.child(this.composer(t, total));
    }
    if (!compact) box.child(h_flex().h(30).px(6).gap(2).flex_none().items_center().border_t(1).border_color(t.border)
      .child(this.button(t, "open-trees", CHROME("layers"), "Worktrees", () => this.menu({ kind: "worktrees" }), { label: "Worktrees" }))
      .child(div().flex_1())
      .child(this.button(t, "full-diff", CHROME("git-compare"), "Review changes side by side", () => this.review("work"), { label: "Diff" }))
      .child(this.button(t, "full-graph", ICON("graph"), "Open the full commit graph", () => this.review("graph"), { label: "Git Graph" })));
    return box;
  }

  // The files of a commit or a stash, under what is said about it.
  changed(t, sha, top) {
    const d = this.details.get(sha), files = d?.files ?? [], selection = this.sel;
    if (this.detailTotals?.sha !== sha) this.changedScroll?.scroll_to_item(0);
    if (this.detailTotals?.sha !== sha || this.detailTotals.files !== files || this.detailTotals.count !== files.length) {
      let add = 0, del = 0;
      for (const f of files) { add += f.add || 0; del += f.del || 0; }
      this.detailTotals = { sha, files, count: files.length, add, del };
    }
    const { add, del } = this.detailTotals;
    const box = v_flex().size_full().min_h(0).p(6);
    // Keep the commit and its actions outside the virtual rows. Long stash
    // messages and comparisons must leave space for at least one file.
    const header = top(d);
    if (selection.kind === "stash" || selection.other)
      header.id("git-change-summary").max_h(Math.max(40, (this.detailHeight ?? 170) - 36 - ROW)).overflow_y_scrollbar();
    box.child(header.flex_none())
      .child(this.heading(t, d?.loading || !d ? "Reading…" : d.error ? "Could not be read" : `${files.length} file${files.length === 1 ? "" : "s"}`,
        [div().text_color(t.ansi2).child(add ? `+${add}` : ""), div().text_color(t.ansi1).child(del ? `−${del}` : "")]));
    if (!files.length) return box;
    const wide = this.panelWidth - (this.bare ? 12 : 14);
    // File order is immutable within this revision. Include it in the key
    // so a late release cannot pick the same index in another commit.
    const prefix = sha + "/";
    const current = key => {
      if (key.startsWith(prefix) && this.sel === selection && this.details.get(sha)?.files === files && this.context === this.key())
        return files[Number(key.slice(prefix.length))];
    };
    const list = v_virtual_list("git-changed", files.length, ROW, i => prefix + i, range =>
      files.slice(range.start, range.end).map((f, i) => this.file(t, "git-c-" + (range.start + i), f, wide)))
      .track_scroll(this.changedScroll).size_full()
      .on_item_click((key, cx) => {
        const f = current(key);
        if (!f || !this.settled()) return;
        this.show(f.path, f.untracked ? "untracked" : null);
        cx.notify();
      })
      .on_item_secondary_click(key => {
        const f = current(key);
        if (f) this.menu({ kind: "file", path: f.path, mark: f.mark, staged: false, work: false });
      });
    return box.child(div().relative().flex_1().min_h(0).child(list)
      .child(Scrollbar.vertical("git-changed").viewport_from_layout().absolute().inset_0()));
  }

  detail(t) {
    const s = this.sel;
    if (!s) return div().p(14).text_size(FONT.label).text_color(t.dim).child(this.root && !this.loading ? "Select a commit to see what it changed" : "");
    if (s.kind === "work") return this.work(t);
    if (s.kind === "stash") {
      const stash = this.stashes.find((x) => x.sha === s.sha);
      if (!stash) return div();
      const same = { refs: [[stash.ref, stash.sha]] };
      // In the Refs view the lower half is there for the stash only, so it can be put away.
      const put = this.view === "refs";
      return this.changed(t, s.sha, () => v_flex().px(8).pt(4).pb(6).gap(6)
        .child(h_flex().gap(6).items_start()
          .child(div().flex_1().min_w(0).text_color(t.foreground).child(stash.subject || stash.ref))
          .when(put, (e) => e.child(this.button(t, "git-stash-close", CHROME("x"), "Close", () => this.unpick()))))
        .child(h_flex().gap(4).items_center().text_size(FONT.meta).text_color(t.dim)
          .child(div().flex_1().child(`${stash.ref} · ${git.when(stash.time)}`))
          .child(this.button(t, "git-stash-apply", ICON("down"), "Apply, and keep the stash", (cx) => this.ask({ op: "stash-apply", ref: stash.ref, expect: same }, cx), { label: "Apply" }))
          .child(this.button(t, "git-stash-pop", ICON("down"), "Apply, and drop the stash", (cx) => this.ask({ op: "stash-pop", ref: stash.ref, expect: same }, cx), { label: "Pop" }))));
    }
    const pair = this.pair();
    if (pair) return this.changed(t, `${pair.from.sha}..${pair.to.sha}`, (d) => this.compared(t, pair, d));
    const c = this.commits[this.index.get(s.sha)];
    if (!c) return div();
    const run = this.hub?.runs?.[c.sha];
    const title = div().id("git-commit-subject").w_full().min_w(0).truncate().font_medium().child(c.subject || "(no subject)");
    return this.changed(t, c.sha, () => h_flex().id("git-commit-summary").h(ROW).flex_none().px(8).gap(6).items_center()
      .child(div().flex_1().min_w(0).overflow_hidden().child(this.commitCards().title(t, title, c, this.pills.get(c.sha) ?? [])))
      .when(Boolean(run), e => e.child(h_flex().id("git-run").flex_none().size(18).items_center().justify_center()
        .cursor_pointer().hover(x => x.bg(t.hover)).tooltip(`${run?.name} · ${run?.state} · ${run?.state === "fail" ? "Show failed step" : "Open workflow run"}`)
        .on_click((_e, cx) => this.ask(run.state === "fail" ? { op: "failure", run } : { op: "url", url: run.url }, cx))
        .child(div().size(7).rounded(4).bg(checkColor(t, run?.state)))))
      .child(h_flex().id("git-sha").flex_none().gap(3).items_center().text_size(FONT.meta).text_color(t.dim)
        .cursor_pointer().hover(x => x.text_color(t.foreground)).tooltip("Copy the commit ID")
        .on_click((_e, cx) => this.ask({ op: "copy", text: c.sha }, cx))
        .child(div().font_family(settings().font_family ?? "JetBrains Mono").child(short(c.sha)))
        .child(svg(ICON("copy")).size(10))));
  }

  // Above the files two commits differ by: the two of them, the older one first. A click on
  // one scrolls the graph to its row. `d`: what was read of them.
  compared(t, pair, d) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const end = (label, c) => h_flex().id(`git-end-${label}`).h(22).mx(-4).px(4).gap(6).items_center().rounded(5).text_size(FONT.label).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip("Show in the graph")
      .on_click((_e, cx) => { this.reveal(c.sha); cx.notify(); })
      .child(div().flex_none().w(30).text_size(FONT.meta).text_color(t.accent).child(label))
      .child(div().flex_none().text_size(FONT.meta).text_color(t.dim).font_family(mono).child(short(c.sha)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(c.subject))
      .child(div().flex_none().text_size(FONT.meta).text_color(t.dim).child(git.ago(c.time)));
    return v_flex().px(8).pt(4).pb(6).gap(5)
      .child(div().text_color(t.foreground).font_medium().child("Changes between two commits"))
      .child(v_flex().gap(1).child(end("from", pair.from)).child(end("to", pair.to)))
      // Not one after the other: the diff is of one commit's files with the other's.
      .when(Boolean(d?.apart), (e) => e.child(div().text_size(FONT.meta).text_color(t.muted)
        .child("Separate lines of history: what only the first commit has shows as removed.")));
  }

  // The lower half's height, from `split`: before it was ever dragged, 42% of the panel
  // between 170 and 460 px, as it always was.
  lower(tall) {
    const want = this.split === null ? Math.max(170, Math.min(460, tall * SPLIT)) : tall * this.split;
    return Math.round(Math.max(SPLIT_LEAST, Math.min(tall - SPLIT_LEAST - 80, want)));
  }

  // The line between the graph and the lower half: dragged, it moves; a double-click puts it
  // back where it was at first. It reaches 3 px above the line, over the graph's last row.
  splitter(t, lower) {
    return div().id("git-split").absolute().left(0).right(0).top(-4).h(7).cursor_row_resize()
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e.click_count > 1) { this.split = null; this.remember("split", ""); this.dragging = null; cx.notify(); return; }
        // The next frame draws the window's observers: the drag follows the pointer from there.
        this.dragging = { y: e.position.y, from: lower };
        cx.notify();
      });
  }

  // The pointer moved with the line held. Positions come in the window's pixels.
  drag(m, zoom, tall, cx) {
    const d = this.dragging;
    if (!d) return;
    // Its release went outside the window and was never seen.
    if (m.pressed_button !== "left") { this.drop(cx); return; }
    // Kept inside lower()'s limits, so dragging back past one moves the line at once.
    const to = Math.max(SPLIT_LEAST, Math.min(tall - SPLIT_LEAST - 80, d.from + (d.y - m.position.y) / zoom));
    this.split = to / tall;
    cx.notify();
  }

  drop(cx) {
    if (!this.dragging) return;
    this.dragging = null;
    if (this.split !== null) this.remember("split", String(this.split));
    cx.notify();
  }

  // The review pane still needs its list while the sidebar is filtered or loading.
  listSource() {
    if (this.view === "work" && !this.filtering) return { kind: "work" };
    const s = this.sel;
    if (this.view !== "graph" || s?.kind !== "commit" || s.other) return null;
    const c = this.commits[this.index.get(s.sha)], detail = this.details.get(s.sha);
    if (!c || detail?.loading || detail?.error || !detail?.files?.length) return null;
    return { kind: "commit", sha: c.sha, parent: c.parents[0] ?? null };
  }

  publishList(cx) {
    const source = this.root && this.context === this.key() && this.listSource();
    const next = source ? { root: this.root, on: this.on ?? null, wsl: this.wsl ?? null, ...source } : null;
    const key = JSON.stringify(next);
    if (this.listKey === key) return;
    this.listKey = key;
    this.after(cx, () => {
      if (this.listKey === key && JSON.stringify(shared(SIDEBAR_LIST) ?? null) !== key) setShared(SIDEBAR_LIST, next);
    });
  }

  render(cx) {
    if (this.other) return this.other.render(cx);
    for (const [name, value] of Object.entries(this.pending)) localStorage.setItem(name, value);
    this.pending = {};
    const shown = this.shows();
    if (shown && this.key() !== this.context) this.after(cx, async (cx) => { if (this.key() !== this.context) this.refresh(cx); });
    const nav = shown && !this.pin && shared(NAV);
    if (nav && nav.at !== this.navAt && nav.tab === focused()?.tab && Date.now() - nav.at < 10000) {
      const ready = this.root && this.key() === this.context;
      if (ready || ["source-control", "open-refs", "refresh"].includes(nav.name)) {
        this.navAt = nav.at;
        this.after(cx, async cx => {
          if (shared(NAV)?.at !== nav.at) return;
          setShared(NAV, null);
          if (nav.tab !== focused()?.tab || !this.shows()) return;
          this.command(nav, cx);
          cx.notify();
        });
      }
    }
    if (shown) this.refreshChanges(cx, shared("loopy-git.index-changed"));
    // A menu or a dialog left something to do. Taken in a task: only one copy gets it.
    if (ops.waiting()) this.after(cx, async (cx) => {
      const r = ops.take(r => r.op === "init" || r.op === "clone"
        ? this.where().cwd === r.root && (r.on ?? null) === (this.where().on ?? null)
        : r.root === this.root && (r.on ?? null) === (this.on ?? null));
      if (r) { await this.act(r, cx); cx.notify(); }
    });
    const colors = theme();
    const t = { ...colors, ansi1: colors.git_deleted ?? colors.ansi1,
      ansi2: colors.git_added ?? colors.ansi2, blocked: colors.git_modified ?? colors.blocked };
    // The size comes in the window's pixels: at a zoom, more of them than the panel's own.
    const zoom = Number(settings()?.zoom) || 1, tall = (this.size?.height ?? 700) / zoom;
    const lower = this.lower(tall);
    this.detailHeight = lower;
    this.panelWidth = (this.size?.width ?? 300) / zoom;
    // The sidebar supplies its own frame and background.
    const p = props(), bare = this.bare = p?.bare === true || (!p?.overlay && !this.pin && inSheet());
    if (bare && !p?.overlay && shown && !checking()) this.publishList(cx);
    const el = v_flex().id("git-panel").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(FONT.body)
      .when(!bare, (e) => e.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_size_change((size, cx) => { this.size = size; cx.notify(); })
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
        // In the filter, Escape empties it, and with nothing in it gives the keyboard back.
        else if (e.key === "escape" && this.finding) {
          if (this.query) this.filter(""); else { this.finding = false; this.handle.focus(); }
          cx.stop_propagation(); cx.notify();
        }
      })
      .when(Boolean(this.dragging), (e) => e
        .on_window_mouse_move((m, cx) => this.drag(m, zoom, tall, cx))
        .on_window_mouse_up("left", (_m, cx) => this.drop(cx)))
      .child(this.head(t));
    if (!this.root) el.child(this.welcome(t));
    else if (this.view === "work") el.child(div().flex_1().min_h(0).child(this.work(t)));
    else el
      .child(this.view === "refs" ? this.refs(t) : this.graph(t))
      // Under the Refs list only for a stash, whose files the list can't show: a branch's
      // row says what its commit is, and the list has the panel's height for itself.
      .when(this.view !== "refs" || this.sel?.kind === "stash", (e) => e
        .child(div().flex_none().relative().h(lower).border_t(1).border_color(this.dragging ? t.accent : t.border)
          .child(this.detail(t))
          .child(this.splitter(t, lower))));
    const tasks = this.tasks;
    this.tasks = [];
    for (const body of tasks) this.after(cx, body);
    return el;
  }
}
