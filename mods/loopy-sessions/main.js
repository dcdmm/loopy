// History loads only in the visible stack child. Rename events use the
// separate identity check in names.js without loading the conversation list.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Popover, Popup, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { agents as reportedAgents, checking, openOverlay, props, settings, theme, window } from "herdr";
import { AgentMessage, eligible } from "./message.js";
import { DraftButton, draftBudget } from "./draft.js";
import { SourceView } from "./source.js";
import { ListReader } from "./list-reader.js";
import { Delegations } from "./delegations.js";
import { NameObserver, savedNames } from "./names.js";
import { actOnReport, inboxRows, listenInbox, nextHint, nextPending, snapshot } from "./inbox.js";
import { agents, identities, launch, liveRows, localTerminals, location, prepareJump, read, reference, searchSignal } from "./reader.js";

const icon = (name, size = 14) => svg("mods/workspace-chrome/" + name + ".svg").size(size).flex_none();
const logo = (agent, t) => {
  if (!agents[agent]) return svg("icons/agent.svg").size(15).text_color(t.muted).flex_none();
  const path = "icons/" + agents[agent].icon + ".svg";
  // Codex includes a white background. Tinting the whole SVG hides its logo.
  return (agent === "pi" ? svg(path).text_color(t.foreground) : image(path)).size(agent === "pi" ? 19 : 15).flex_none();
};
const pad = value => String(value).padStart(2, "0");
const GROUP_HEIGHT = 30, ROW_HEIGHT = 48, RECENT_LIMIT = 12, HISTORY_PAGE = 100;
const GLANCE_OPEN = 80, GLANCE_SETTLE = 60, WARM_PAGE = 160;
const WHEEL_LINE = 13, GLIDE_MS = 95, WHEEL_SETTLE = 90;
const GRIP_HEIGHT = 14;
const MORE_WIDTH = 22, ROW_PAD = 8, META_GAP = 6;
function splitLayout(height, ratio, heights = [], footer = 0) {
  const space = Math.max(0, height - GRIP_HEIGHT);
  const min = Math.min(108, space / 2);
  let list = Math.round(space * (ratio ?? 0.45));
  // Avoid a sliver of the next row at the initial split. Never snap a
  // manual drag or move the divider in response to the scroll offset.
  if (ratio == null) {
    let boundary = footer;
    for (const h of heights) {
      boundary += h;
      if (Math.abs(boundary - list) <= ROW_HEIGHT / 3) { list = boundary; break; }
      if (boundary > list) break;
    }
  }
  list = Math.max(min, Math.min(space - min, list));
  return { list, details: space - list, space };
}
const sessionId = row => row.agent + "/" + row.id;
// The hover card is a native popup that can paint above a modal. Overlay
// instances share only their live IDs with this window's sidebar.
const messages = Symbol.for("loopy-sessions.message-dialogs");
const messaging = () => globalThis[messages]?.size > 0;
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;

function elapsed(updated, now = Date.now()) {
  const minutes = Math.floor((now - updated) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  if (minutes < 10080) return Math.floor(minutes / 1440) + "d";
  const date = new Date(updated);
  return months[date.getMonth()] + " " + date.getDate();
}

function grouped(items, now = new Date(), folded = new Set()) {
  const rows = [], today = day(now);
  let heading;
  for (const item of items) {
    const date = new Date(item.updated), age = today - day(date);
    const group = age <= 0 ? "Today" : age === 1 ? "Yesterday" : age < 7 ? "Previous 7 days"
      : months[date.getMonth()] + " " + date.getFullYear();
    if (group !== heading?.group) {
      heading = { key: "group-" + group, group, count: 0 };
      rows.push(heading);
    }
    heading.count++;
    if (folded.has(heading.key)) continue;
    const when = age <= 1 ? pad(date.getHours()) + ":" + pad(date.getMinutes())
      : months[date.getMonth()] + " " + date.getDate();
    rows.push({ ...item, when });
  }
  return rows;
}

const needsSnippet = (cache, key) => !cache.has(key) || cache.get(key)?.stale;

// Keep the first literal hit visible even if its prefix is a long path.
// Ordinary rows stay plain text. Never parse conversation text as markup.
function markedText(t, pattern, text) {
  const match = pattern?.exec(text);
  if (!match) return text;
  return h_flex().w_full().min_w(0).overflow_hidden().whitespace_nowrap()
    .when(match.index > 0, el => el.child(div().min_w(0).max_w("40%").truncate().text_ellipsis_start()
      .child(text.slice(0, match.index))))
    .child(div().flex_none().max_w("60%").truncate().rounded(3).bg(t.selection).text_color(t.foreground)
      .font_semibold().child(match[0]))
    .child(div().flex_1().min_w(0).truncate().child(text.slice(match.index + match[0].length)));
}

// The native list owns scrolling, clipping and hit testing. Its offset jumps
// immediately on a wheel tick. Keep a few extra rows painted on both sides
// so the whole list can ease into that offset without exposing a blank strip.
class SessionScroll {
  handle = VirtualListScrollHandle.new();
  buffer = ROW_HEIGHT * 3;
  travel = 0;
  last = 0;
  pending = 0;

  measure(rows) {
    const heights = rows.map(row => row.group ? GROUP_HEIGHT : ROW_HEIGHT);
    this.sizes = [this.buffer, ...heights, this.buffer];
    this.total = heights.reduce((n, h) => n + h, 0);
    return heights;
  }

  release() { this.handle.release(); }
  offset() { return this.handle.offset(); }
  viewport_size() {
    const { width, height } = this.handle.viewport_size();
    return { width, height: Math.max(0, height - 2 * this.buffer) };
  }

  scroll_to_item(index, strategy) {
    this.pending = 0;
    if (index <= 0) {
      this.last = 0;
      return this.handle.scroll_to_item(0);
    }
    if (strategy === "center") return this.handle.scroll_to_item(index + 1, strategy);
    // For top alignment include the rows hidden above the viewport.
    let start = index + 1, left = this.buffer;
    while (start > 0 && left > 0) left -= this.sizes[--start];
    this.handle.scroll_to_item(start);
  }

  wheel(event, cx) {
    const y = this.offset().y, dy = y - this.last;
    this.last = y;
    // Pixel input already has its own momentum. Don't animate a scrollbar
    // drag, a programmatic jump, or a wheel tick against the end of the list.
    const lines = event.delta_lines?.y;
    if (!Number.isInteger(lines) || dy * lines >= 0 || Math.abs(dy) > Math.abs(lines) * WHEEL_LINE + 1) return;
    // Bound the outstanding motion during a fast spin. GPUI interpolates
    // from its current position when another tick changes the destination.
    const now = Date.now();
    const remaining = this.pending * Math.max(0, 1 - (now - (this.at ?? now)) / GLIDE_MS) ** 2;
    this.at = now;
    this.pending = Math.max(-this.buffer, Math.min(this.buffer, remaining + dy));
    const step = Math.round(this.pending - remaining);
    if (!step) return;
    this.travel += step;
    cx.notify();
  }

  list(rows, renderRow, press, pick, menu) {
    const { travel, buffer } = this;
    const list = v_virtual_list("session-list", this.sizes.length, this.sizes,
      i => rows[i - 1]?.key ?? (i ? "session-end" : "session-start"),
      range => Array.from({ length: range.end - range.start }, (_, n) => {
        const row = rows[range.start + n - 1];
        return row ? renderRow(row).line_height("20px") : div().h(buffer);
      })).size_full().line_height(WHEEL_LINE + "px").track_scroll(this.handle)
      .on_item_click(pick).on_item_secondary_click(menu);
    return div().absolute().inset_0().overflow_hidden()
      // The two offsets cancel at rest. During motion only the inner offset
      // animates, entirely in GPUI, including the native click targets.
      .child(div().absolute().left(0).right(0).top(travel - buffer).bottom(-travel - buffer)
        .child(div().id("session-glide").absolute().left(0).right(0).h_full().top(-travel)
          .transition("top", { duration: GLIDE_MS, easing: "ease-out" })
          .on_mouse_down("left", press).child(list)))
      .child(Scrollbar.vertical("session-list").viewport_from_layout().scroll_size(0, this.total).absolute().inset_0());
  }
}

// Allow two extra rows on either side. Skip body hits, which already
// have a better snippet than the conversation's most recent turn.
function visibleMessages(rows, heights, scroll, cache, overscan = 2) {
  const batch = [];
  const y0 = scroll.offset().y;
  const first = y0 - ROW_HEIGHT * overscan;
  const end = y0 + (scroll.viewport_size().height || 600) + ROW_HEIGHT * overscan;
  let y = 0, size = 0;
  for (let i = 0; i < rows.length && y < end; i++) {
    y += heights[i];
    const row = rows[i];
    if (y <= first || row.group || row.terminal || row.match || !needsSnippet(cache, row.key)) continue;
    const ref = { ...reference(row), updated: row.updated };
    size += JSON.stringify(ref).length;
    if (batch.length && (batch.length === 24 || size > 20000)) break;
    batch.push(ref);
  }
  return batch;
}

function button(t, id, label, action, active = false) {
  return h_flex().id(id).flex_none().items_center().justify_center().px(7).gap(4).h(25).rounded(5)
    .text_size(13).text_color(active ? t.foreground : t.muted).cursor_pointer()
    .when(active, el => el.bg(t.raised))
    .hover(s => s.bg(t.hover).text_color(t.foreground))
    .on_click((e, cx) => action(cx, e)).child(label);
}

function quotes(row, selected) {
  const provider = agents[row.agent].label;
  // Keep local navigation details out of the quote and never forward the
  // session title (often its first question) or any adjacent messages.
  return [...selected].sort(([a], [b]) => a - b).map(([start, msg]) => {
    const role = msg.role === "user" ? "You" : provider;
    const name = role + (start == null ? " · Latest reply" : " #" + (start + 1)) +
      (msg.range ? " · Excerpt" : "");
    return { label: name, text: msg.text, source: provider + " session " + row.id.slice(0, 8) + " · " + name,
      origin: { row: reference(row), start, anchor: msg.anchor, offset: msg.offset, range: msg.range } };
  });
}

// Follow the same glyphs and theme roles as Projects. Herdr's "done" is an
// unread reply, independent of whether the user put a thread away.
function indicator(t, status) {
  const color = t[status] ?? t.dim;
  const label = { blocked: "Needs you", working: "Working", done: "New reply", idle: "Open" }[status];
  return h_flex().w(14).flex_none().items_center().justify_center().text_color(color).accessibility_label(label)
    .when(status === "blocked", el => el.child(div().text_size(12).font_semibold().child("!")))
    .when(status === "working", el => el.child(icon("spinner", 12).spin(900)))
    .when(status === "done", el => el.child(div().size(7).rounded_full().bg(color)))
    .when(status === "idle", el => el.child(div().size(7).rounded_full().border_1().border_color(color)));
}

export default class Sessions extends View {
  init(_props, cx) {
    const dialog = props();
    if (dialog?.draftButton) {
      this.draftButton = new DraftButton(dialog.overlay);
      return;
    }
    if (dialog?.overlay && (dialog.agentMessage || dialog.delegation)) {
      if (dialog.agentMessage) this.message = new AgentMessage(dialog, cx);
      else this.delegations = new Delegations(dialog);
      (globalThis[messages] ??= new Set()).add(dialog.overlay);
      return;
    }
    if (dialog?.observeNames) {
      this.names = new NameObserver();
      if (!checking()) listenInbox(cx);
      return;
    }
    this.delegations = new Delegations();
    this.reader = new ListReader(cx, read);
    this.items = [];
    this.rows = [];
    this.mode = "recent";
    this.scope = "project";
    this.recentScope = "all";
    this.folded = new Set();
    this.agent = null;
    this.generation = 0;
    this.live = new Map();
    this.historyPages = new Map();
    this.previewFocus = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Search sessions…" });
    this.scroll = new SessionScroll();
    this.input.on("change", (_e, cx) => {
      const query = this.input.value().trim();
      if (query !== this.query) {
        // Allow another keystroke at the current typing pace, with a little
        // slack. Start each new burst at the longer delay.
        const now = Date.now();
        const delay = this.lastEdit ? Math.min(180, Math.max(100, now - this.lastEdit + 50)) : 180;
        this.lastEdit = query ? now : null;
        this.search(cx, { edit: true, delay: query ? delay : 0 });
      }
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.search(cx, { edit: true }));
  }

  close() {
    this.closed = true;
    if (this.draftButton) return this.draftButton.close();
    if (this.message || this.delegations?.overlay) {
      globalThis[messages]?.delete(this.message?.overlay ?? this.delegations.overlay);
      this.message?.close();
      this.delegations?.clear();
      return;
    }
    if (this.names) { this.names.closed = true; return; }
    this.invalidate();
    this.reader.close();
    this.historyPages.clear();
    this.previewFocus.release();
    this.input.release();
    this.scroll.release();
  }

  invalidate() {
    this.generation++;
    this.preview?.source?.close();
    if (this.searching && !this.reader.cancel(this.searching.id)) this.searching.cancel();
    this.searching = null;
    this.searchBase = this.localHits = null;
    this.delegations.clear();
    this.resetRefresh();
    this.overList = this.extended = false;
    this.timer?.cancel();
    this.timer = null;
    this.snippetTimer?.cancel();
    this.snippetTimer = this.reading = null;
    this.snippets = new Map();
    this.cancelHover();
    this.pages = new Map();
    this.pressed = this.prefetch = this.warmJump = null;
    this.preview = this.click = this.more = this.error = this.menu = this.quoting = null;
    this.doneOpen = false;
    this.folded.clear();
    if (this.mode === "inbox") this.folded.add("inbox-handled");
    this.expanded = this.picker = this.loading = false;
  }

  current(ticket) {
    if (this.closed || ticket !== this.generation) return false;
    if (this.where && this.where.key === location()?.key) return true;
    // A hidden stack child may receive no render at all until it reopens.
    // Don't leave a cancelled read looking like a load in progress.
    this.where = null;
    this.invalidate();
    this.reader.close();
    return false;
  }

  sync(cx) {
    const where = checking() ? null : location();
    if (where?.key === this.where?.key) return;
    // Focusing an agent in another project keeps the same cross-project inbox.
    if (this.mode === "inbox" && where && this.where && !where.remote && !this.where.remote &&
        this.where.wsl === where.wsl && this.where.windows === where.windows) {
      this.where = where;
      return;
    }
    this.where = where;
    this.watch = null;
    this.live.clear();
    this.invalidate();
    this.items = this.rows = [];
    this.root = null;
    if (!where || where.remote) return this.reader.close();
    this.storageKey = JSON.stringify(["sessions.done", where.wsl ? "wsl:" + where.wsl : where.windows ? "windows" : "local"]);
    this.done = new Set();
    this.restored = new Map();
    this.pinned = new Map();
    try {
      const saved = JSON.parse(localStorage.getItem(this.storageKey) || "{}");
      if (Array.isArray(saved.done)) this.done = new Set(saved.done.filter(k => typeof k === "string"));
      if (Array.isArray(saved.restored)) this.restored = new Map(saved.restored);
      if (Array.isArray(saved.pinned)) {
        for (const pair of saved.pinned) {
          if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string" &&
              /^[a-zA-Z0-9_-]{1,32}$/.test(pair[1]) &&
              !this.done.has(pair[0])) this.pinned.set(pair[0], pair[1]);
        }
      }
    } catch { /* A missing or damaged preference never blocks history. */ }
    this.search(cx);
  }

  observe(cx) {
    // Share the host snapshot. Inbox includes other projects and omits
    // acknowledged replies, so counting the visible running rows is wrong.
    const events = reportedAgents();
    const terminals = localTerminals(events), refs = identities(terminals);
    if (!this.expanded) {
      const { blocked, done } = snapshot(this.query, this.agent, events);
      this.pendingCount = blocked.length + done.length;
    }
    this.aliases = savedNames(this.where);
    const signature = JSON.stringify(refs);
    const statuses = JSON.stringify(terminals.map(t => [t.status, t.name]));
    if (this.watch && (this.watch.signature !== signature || this.watch.statuses !== statuses))
      this.scheduleRefresh(cx, true);
    if (this.watch?.signature === signature && !this.watch.recheck) {
      if (this.watch.statuses !== statuses) {
        this.watch.statuses = statuses;
        this.watch.terminals = terminals;
        this.rebuild();
      }
      return;
    }
    const where = this.where;
    const running = this.watch?.signature === signature ? this.watch.running : {};
    const watch = this.watch = { signature, terminals, statuses, running };
    this.rebuild();
    if (!refs.length) return;
    cx.spawn(async cx => {
      try {
        const reply = await read(where, { op: "running", terminals: refs });
        if (this.closed || this.watch !== watch) return;
        if (location()?.key !== where.key) { this.watch = null; return; }
        watch.running = reply.running || {};
        this.rebuild();
        if (!this.loading && this.needLive()) this.load(cx);
        cx.notify();
      } catch { /* History remains available even if no process can be identified. */ }
    });
  }

  listScope() {
    return !this.where.cwd ? "all" : this.mode === "recent" ? this.recentScope : this.scope;
  }

  // Terminals without history have no row from the project-filtered reader.
  inProject(cwd) {
    if (this.listScope() === "all") return true;
    if (!cwd) return false;
    const normalize = p => (this.where.windows ? p.replaceAll("\\", "/").toLowerCase() : p).replace(/\/+$/, "");
    const base = normalize(this.root || this.where.cwd), path = normalize(cwd);
    return path === base || path.startsWith(base + "/");
  }

  // Recent used to include active rows anywhere in the first 100 results.
  // Read beyond the small first page only if a verified row is actually missing.
  needLive() {
    return this.mode === "recent" && !this.query && this.more && this.items.length < 100 &&
      Object.values(this.watch?.running || {}).some(match =>
        (!this.agent || match.agent === this.agent) && this.inProject(match.cwd) &&
        !this.items.some(row => sessionId(row) === sessionId(match)));
  }

  // A new agent may not have any history yet. Keep its explicit terminal
  // until a verified conversation can supply the normal history actions.
  runningRows(terminals) {
    if (!terminals.length) return [];
    const linked = new Map();
    for (const row of this.items) {
      const terminal = this.live.get(row.key);
      if (terminal?.agent === row.agent && !linked.has(terminal.address)) linked.set(terminal.address, row);
    }
    return terminals.filter(t => eligible(t) && (!this.agent || t.agent === this.agent) &&
      (linked.has(t.address) || this.inProject(t.cwd))).map(t => {
      if (linked.has(t.address)) return linked.get(t.address);
      return { key: ["terminal", t.agent, t.address, t.created, t.pid, t.foreground?.pid].join("-"), terminal: t,
        agent: t.agent, title: t.name || t.title || agents[t.agent].label, cwd: t.cwd || "" };
    });
  }

  rebuild() {
    if (this.mode === "inbox") {
      const groups = snapshot(this.query, this.agent);
      this.pendingCount = groups.blocked.length + groups.done.length;
      this.rows = inboxRows(groups, this.folded);
      this.heights = this.scroll.measure(this.rows);
      if (this.menu && !this.rows.some(row => row.key === this.menu.row.key)) this.menu = null;
      return;
    }
    this.needRecent = false;
    const watch = this.watch;
    const items = this.localHits ? this.items.concat(this.localHits) : this.items;
    this.live = liveRows(items, watch?.terminals || [], watch?.running || {}, this.where.windows);
    if (this.mode === "history") this.rows = grouped(items, new Date(), this.folded);
    else if (this.query) this.rows = items;
    else {
      const running = this.runningRows(watch?.terminals || []);
      const linked = new Set(running.filter(row => !row.terminal).map(sessionId));
      const archived = [], recent = [], pinned = new Map();
      for (const item of this.items) {
        const id = sessionId(item);
        if (this.pinned.has(id)) {
          if (!linked.has(id) && !pinned.has(id)) pinned.set(id, item);
        } else if (this.done.has(id)) {
          if (!linked.has(id)) archived.push(item);
        } else recent.push(item);
      }
      const at = row => Math.max(row.updated, this.restored.get(sessionId(row)) || 0);
      if (this.restored.size) recent.sort((a, b) => at(b) - at(a));
      // A restored conversation may be older than the first disk page.
      const last = recent[RECENT_LIMIT - 1];
      this.needRecent = !last || this.listScope() === "all" && [...this.restored].some(([id, time]) =>
        time >= at(last) && (!this.agent || id.startsWith(this.agent + "/")) &&
        !recent.some(row => sessionId(row) === id));
      // Count live conversations toward the same first page budget. Do
      // not fetch a whole extra page just to replace a row moved above.
      const latest = recent.filter((item, i) => (i < RECENT_LIMIT || this.live.has(item.key)) && !linked.has(sessionId(item)));
      this.rows = [];
      const section = (key, group, items) => {
        if (!items.length) return;
        this.rows.push({ key, group, count: items.length });
        if (!this.folded.has(key)) this.rows.push(...items);
      };
      if (running.length || pinned.size) {
        const top = [...this.pinned.keys()].reverse().map(id => pinned.get(id)).filter(Boolean);
        section("pinned", "Pinned", top);
        section("running", "Running", running);
        section("recent", "Recent", latest);
      } else this.rows = latest;
      const count = this.more ? [...this.done].filter(id => !linked.has(id) && (!this.agent || id.startsWith(this.agent + "/"))).length
        : archived.length;
      this.missingDone = count > archived.length;
      if (count) {
        // Unloaded archives may belong to other projects. Don't present a
        // global count as the number in the current project.
        this.rows.push({ key: "done", group: "Done", count: this.missingDone && this.listScope() === "project" ? null : count });
        if (this.doneOpen) this.rows.push(...archived);
      }
    }
    this.heights = this.scroll.measure(this.rows);
  }

  mark(row, cx, action = "done") {
    if (!this.current(this.generation) || this.starting) return;
    const id = sessionId(row), done = new Set(this.done), restored = new Map(this.restored);
    const pinned = new Map(this.pinned);
    const restore = action === "done" && done.has(id);
    if (action === "pin") {
      done.delete(id);
      if (!pinned.delete(id)) pinned.set(id, row.key);
      restored.delete(id);
    } else if (restore) {
      done.delete(id);
      restored.set(id, Date.now());
      if (restored.size > RECENT_LIMIT) restored.delete(restored.keys().next().value);
    } else {
      done.add(id);
      pinned.delete(id);
      restored.delete(id);
    }
    this.menu = null;
    try {
      // The opaque key locates an older pin without persisting a path or a prompt.
      localStorage.setItem(this.storageKey, JSON.stringify({ done: [...done], restored: [...restored], pinned: [...pinned] }));
    } catch {
      this.error = "Could not save the session list.";
      cx.notify();
      return;
    }
    this.done = done;
    this.restored = restored;
    this.pinned = pinned;
    if (pinned.has(id)) this.folded.delete("pinned");
    if (restore || !pinned.has(id) && action === "pin") this.folded.delete("recent");
    this.resetRefresh();
    this.recentPage = null;
    this.error = this.preview = this.click = null;
    this.expanded = false;
    this.rebuild();
    if (this.more && this.needRecent && !this.loading) this.load(cx);
    if (this.mode === "recent" && !this.query) {
      if (restore) this.scroll.scroll_to_item(Math.max(0, this.rows.findIndex(r => r.key === row.key)));
      if (pinned.has(id)) this.scroll.scroll_to_item(0);
    }
    cx.notify();
  }

  // Keep the unfiltered rows for backspacing. A previous body hit is useful
  // only if its excerpt still contains the new literal query.
  localSearch(base, previous) {
    const names = savedNames(this.where), hits = new Map();
    for (const row of previous === base ? base : [...base, ...previous]) {
      const name = names[sessionId(row)];
      if (this.pattern.test(row.title) || this.pattern.test(row.cwd) || this.pattern.test(row.id) ||
          (name && this.pattern.test(name))) {
        hits.set(row.key, row.match ? { ...row, match: "" } : row);
      } else if (row.match && this.pattern.test(row.match)) hits.set(row.key, row);
      else hits.delete(row.key);
    }
    return [...hits.values()].sort((a, b) => b.updated - a.updated).slice(0, HISTORY_PAGE);
  }

  search(cx, { edit = false, delay = 0 } = {}) {
    if (!this.where || this.where.remote || this.closed) return;
    const previous = this.localHits ? this.items.concat(this.localHits) : this.items;
    const base = this.searchBase ?? previous;
    this.invalidate();
    this.items = this.rows = [];
    this.live.clear();
    this.scroll.scroll_to_item(0);
    this.query = this.input.value().trim();
    this.pattern = this.query && this.query.length <= 512
      ? new RegExp(this.query.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"), "iu") : null;
    this.root = null;
    if (this.mode === "inbox") {
      this.watch = null;
      return;
    }
    if (edit && this.pattern) {
      this.searchBase = base;
      this.localHits = this.localSearch(base, previous);
      this.rebuild();
    }
    if (this.mode === "history" && !this.query) {
      const key = this.historyKey();
      const page = this.historyPages.get(key);
      if (page && Date.now() - page.at < 30000) {
        this.items = page.items.slice();
        this.more = page.more;
        this.root = page.root;
        this.snippets = page.snippets;
        this.auto.stamp = page.stamp;
        // Rebuild date headings and live links from current desktop state.
        this.rebuild();
        // A fast tab change may have interrupted the first page after the
        // visible rows arrived. Continue at its cursor, even if the stamp
        // has not changed since then.
        if (this.more && this.items.length < HISTORY_PAGE) this.load(cx);
        this.queueMessages(cx);
        this.scheduleRefresh(cx, true);
        return;
      }
      this.historyPages.delete(key);
    }
    // Only the all-projects Recent page can be shared across locations.
    const cached = this.recentPage;
    if (this.mode === "recent" && !this.query && cached?.host === this.storageKey &&
        cached.project === this.recentProject() && cached.agent === this.agent && Date.now() - cached.at < 3000) {
      this.items = cached.items.slice();
      this.more = cached.more;
      this.auto.stamp = cached.stamp;
      this.extended = cached.extended;
      this.root = cached.root;
      this.snippets = cached.snippets;
      this.rebuild();
      if (this.more && (this.needRecent || this.needLive())) this.load(cx);
      this.queueMessages(cx);
      return;
    }
    if (this.watch && this.mode === "recent" && !this.query) this.rebuild();
    this.loading = true;
    const ticket = this.generation;
    const start = cx => {
      if (this.current(ticket)) this.load(cx);
    };
    if (delay) this.timer = cx.timer.after(delay, start);
    else start(cx);
  }

  historyWindow() {
    // Match the visible rows and lookahead in visibleMessages. A new view
    // can receive its first request before the scroll handle has a size.
    return Math.min(24, Math.ceil((this.scroll.viewport_size().height || 720) / ROW_HEIGHT) + 2);
  }

  listRequest(before, loaded = 0) {
    const where = this.where;
    const scope = this.listScope();
    const args = { op: "list", cwd: where.cwd, scope, agent: this.agent, query: this.query, before };
    if (this.query) {
      const q = this.query.toLowerCase();
      args.nameMatches = Object.entries(savedNames(where))
        .filter(([, name]) => typeof name === "string" && name.toLowerCase().includes(q)).map(([id]) => id);
    } else if (!before && this.mode === "recent") {
      args.limit = Math.min(100, RECENT_LIMIT + this.done.size);
      if (this.pinned.size) args.pinned = [...this.pinned.values()];
    } else if (this.mode === "history") {
      const remaining = this.historyWindow() - loaded;
      if (remaining > 0) args.latestLimit = remaining;
    }
    return args;
  }

  recentProject() {
    return this.listScope() === "project" ? this.where.key : null;
  }

  cacheRecent() {
    this.recentPage = this.items.length > 120 ? null : { items: this.items.slice(), more: this.more,
      project: this.recentProject(), root: this.root, snippets: this.snippets,
      host: this.storageKey, agent: this.agent, at: Date.now(), stamp: this.auto.stamp, extended: this.extended };
  }

  historyKey() {
    return JSON.stringify([this.storageKey, this.where.key, this.where.cwd, this.scope, this.agent]);
  }

  cacheHistory() {
    // Keep the first page with its own cursor, never a truncated copy of an
    // extended list. Only compact summaries survive a tab change.
    const key = this.historyKey();
    this.historyPages.delete(key);
    if (this.items.length > HISTORY_PAGE) return;
    this.historyPages.set(key, { at: Date.now(), root: this.root, stamp: this.auto.stamp,
      items: this.items.slice(), more: this.more, snippets: this.snippets });
    if (this.historyPages.size > 3) this.historyPages.delete(this.historyPages.keys().next().value);
  }

  // Replace the owner on a search, filter, pin or manual page change. A
  // previous check can finish, but can't update or restart this view.
  resetRefresh(stamp) {
    this.auto?.timer?.cancel();
    this.auto = { stamp, delay: 6000 };
  }

  refreshBusy() {
    return this.menu || this.picker || this.starting || this.expanded || this.preview?.drag || Date.now() < this.browsingUntil;
  }

  scheduleRefresh(cx, soon = false) {
    if (this.closed || this.query) return;
    const state = this.auto;
    // A burst of terminal changes should trigger one check, even when it
    // arrives during a previous read. Leave full-text searches alone.
    if (soon && !state.soon) {
      state.timer?.cancel();
      state.timer = null;
      state.soon = true;
    }
    if (state.timer || state.running || this.loading) return;
    if (!window()?.visible) { state.soon = true; return; }
    const working = this.watch?.terminals.some(t => t.status === "working");
    const delay = state.soon ? 650 : working ? 5000 : state.delay;
    state.timer = cx.timer.after(delay, cx => {
      if (this.auto !== state) return;
      state.timer = null;
      // A hidden stack child may retain timers without getting a render.
      const visible = () => window()?.visible && location()?.key === this.where?.key;
      if (!visible()) { this.reader.close(); state.soon = true; state.pending = null; return; }
      if (this.refreshBusy() || (state.pending && this.overList))
        return this.scheduleRefresh(cx, true);
      state.soon = false;
      state.running = true;
      cx.spawn(async cx => {
        try {
          const result = state.pending || await this.refreshPage(state, visible);
          if (this.auto !== state) return;
          if (!visible()) { state.soon = true; return; }
          if (result.unchanged) {
            const page = this.mode === "history" && this.historyPages.get(this.historyKey());
            if (page && page.stamp === state.stamp) page.at = Date.now();
            state.delay = Math.min(30000, state.delay * 2);
            return;
          }
          // Do not move a different conversation under a stationary pointer.
          if (this.refreshBusy() || (this.overList && (result.rows.length !== this.items.length ||
              result.rows.some((row, i) => this.items[i].key !== row.key)))) {
            state.pending = result;
            state.soon = true;
            return;
          }
          if (state.pending) state.soon = true;
          state.pending = null;
          state.delay = 6000;
          state.stamp = result.stamp;
          this.applyRefresh(result, cx);
        } catch {
          // Keep the last good page when a store is temporarily unavailable.
          state.delay = Math.min(30000, state.delay * 2);
        } finally {
          state.running = false;
          if (this.auto === state && visible()) this.scheduleRefresh(cx);
        }
      });
    });
  }

  async refreshPage(state, visible) {
    const result = await this.reader.request(this.where, { ...this.listRequest(), since: state.stamp });
    if (result.unchanged || this.mode !== "history") return result;
    // A budgeted scan can stop before finding even one project match.
    // Complete the first History page before replacing the visible rows.
    while (result.before && result.rows.length < HISTORY_PAGE && this.auto === state && visible()) {
      const next = await this.reader.request(this.where, { ...this.listRequest(result.before, result.rows.length),
        limit: HISTORY_PAGE - result.rows.length });
      result.rows.push(...next.rows);
      if (next.latest) Object.assign(result.latest ??= {}, next.latest);
      result.before = next.before;
    }
    return result;
  }

  applyRefresh(result, cx) {
    if (this.error === this.listError) this.error = this.listError = null;
    const old = new Map(this.items.map(row => [row.key, row]));
    // An agent may have started before its first conversation was on disk.
    if (this.watch?.terminals.length && result.rows.some(row => !old.has(row.key)))
      this.watch.recheck = true;
    const items = result.rows.map(row => {
      const prev = old.get(row.key);
      old.delete(row.key);
      const same = prev && prev.cwd === row.cwd && sessionId(prev) === sessionId(row);
      const unchanged = same && prev.updated === row.updated && prev.title === row.title;
      if (!unchanged) this.pages.delete(row.key);
      if (result.latest && Object.hasOwn(result.latest, row.key)) {
        this.snippets.set(row.key, result.latest[row.key]);
      } else if (!unchanged) {
        // Keep the previous snippet on screen until its replacement arrives.
        const snippet = this.snippets.get(row.key);
        if (same && snippet) this.snippets.set(row.key, { ...snippet, stale: true });
        else this.snippets.delete(row.key);
      }
      return unchanged ? prev : row;
    });
    // Keep pages already opened with Show more or Done and their cursor.
    // Rows that moved to the front have already been removed from old.
    let more = result.before;
    if (this.extended && more) {
      const cutoff = Number(more[0]) / 1000000;
      for (const [key, row] of old) {
        if (row.updated > cutoff || (this.mode === "recent" && this.pinned.has(sessionId(row)))) continue;
        items.push(row);
        old.delete(key);
        more = this.more;
      }
    }
    for (const key of old.keys()) {
      this.pages.delete(key);
      this.snippets.delete(key);
    }
    // Keep the top visible conversation in view when new entries come in
    // above an older page. No scrolling is needed at the top of the list.
    let y = this.scroll.offset().y;
    const anchor = y > 0 ? this.rows.findIndex((row, i) => (y -= this.heights[i]) < 0 && !row.group) : -1;
    const key = this.rows[anchor]?.key;
    this.items = items;
    this.more = more;
    this.root = result.root;
    this.rebuild();
    if (key && this.rows[anchor]?.key !== key) {
      const index = this.rows.findIndex(row => row.key === key);
      if (index >= 0) this.scroll.scroll_to_item(index);
    }
    if (this.mode === "recent") this.cacheRecent();
    else {
      this.recentPage = null;
      this.cacheHistory();
    }
    if (this.more && (this.needRecent || this.needLive() || (this.doneOpen && this.missingDone))) this.load(cx);
    this.queueMessages(cx);
    cx.notify();
  }

  load(cx) {
    const ticket = this.generation, where = this.where;
    const firstHistory = this.mode === "history" && !this.query && this.items.length < HISTORY_PAGE;
    if (this.more && !firstHistory) {
      this.resetRefresh(this.auto.stamp);
      // Detach the first page's summary cache before loading older pages.
      if (this.mode === "history") this.snippets = new Map(this.snippets);
    }
    const keys = new Set(this.items.map(row => row.key));
    const compact = this.mode === "recent" && !this.query;
    const target = compact ? RECENT_LIMIT : firstHistory ? HISTORY_PAGE : this.items.length + HISTORY_PAGE;
    this.loading = true;
    this.error = this.listError = null;
    const signal = this.searching = this.query ? searchSignal() : null;
    cx.spawn(async cx => {
      try {
        // Cancellation saves work. The generation check remains authoritative
        // even when the reader cannot see the signal or has already replied.
        do {
          const request = this.listRequest(this.more, this.items.length);
          if (firstHistory && !this.items.length) request.headLimit = request.latestLimit;
          if (this.mode === "history" && this.more) request.limit = target - this.items.length;
          if (signal) {
            // Preserve the existing request size limit even with many named terminals.
            request.cancel = signal.id;
            if (JSON.stringify(request).length > 24000) delete request.cancel;
          }
          const result = await this.reader.request(where, request);
          if (!this.current(ticket)) return;
          if (!this.more) this.auto.stamp = result.stamp;
          else if (!firstHistory) this.extended = true;
          this.root = result.root;
          for (const row of result.rows) {
            if (keys.has(row.key)) continue;
            this.items.push(row);
            keys.add(row.key);
            // Null means no visible message. Missing keys fall back to the
            // usual viewport batch if the reader reached its time budget.
            if (result.latest && Object.hasOwn(result.latest, row.key))
              this.snippets.set(row.key, result.latest[row.key]);
          }
          this.more = result.before;
          // Only reader results count towards pagination. Keep known matches
          // through sparse scans, then let the completed page win.
          if (this.localHits) this.localHits = this.more && this.items.length < target
            ? this.localHits.filter(row => !keys.has(row.key)) : null;
          this.rebuild();
          if (this.menu && this.query && !this.rows.some(row => row.key === this.menu.row.key)) this.menu = null;
          if (compact) this.cacheRecent();
          if (firstHistory && (this.items.length || !this.more)) this.cacheHistory();
          this.queueMessages(cx);
          cx.notify();
        } while (this.more && (this.items.length < target || this.needRecent || this.needLive() ||
          (this.mode === "recent" && !this.query && this.doneOpen && this.missingDone)));
      } catch (err) {
        if (this.current(ticket)) {
          this.error = this.listError = err.message;
          if (this.localHits) {
            this.localHits = this.menu = null;
            this.rebuild();
          }
        }
      } finally {
        if (this.searching === signal) this.searching = null;
        if (this.current(ticket)) { this.loading = false; cx.notify(); }
        if (signal) await signal.finish();
      }
    });
  }

  queueMessages(cx, delay = 15) {
    if (this.mode === "inbox" || this.closed || this.reading || this.expanded || this.localHits || !this.rows.length) return;
    const recent = this.mode === "recent";
    // Paint the short list immediately. After layout, use only its existing
    // worker for visible summaries. A settled hover takes priority.
    const idle = recent && !this.hoverCard;
    const wanted = () => {
      if (!recent) return true;
      if (this.hoverEvent) return false;
      if (!idle) return !!this.hoverCard;
      return !this.query && !this.preview && !this.picker && !this.menu && !this.starting && this.reader.canPrefetch();
    };
    if (!wanted()) return;
    if (idle) delay = WARM_PAGE;
    this.snippetTimer?.cancel();
    const ticket = this.generation;
    const load = cx => {
      this.snippetTimer = null;
      if (!this.current(ticket) || this.reading || this.expanded || !wanted()) return;
      if (idle && (this.loading || !window()?.visible)) return;
      const rows = visibleMessages(this.rows, this.heights, this.scroll, this.snippets, idle ? 0 : 2);
      if (!rows.length) return;
      this.reading = true;
      const where = this.where;
      cx.spawn(async cx => {
        let latest;
        try { latest = (await this.reader.request(where, { op: "latest", rows }, { idleOnly: idle }))?.latest; }
        catch { /* A stale preview must not block history or resume. */ }
        if (!this.current(ticket)) return;
        this.reading = false;
        if (idle && !latest) {
          if (this.hoverCard) this.queueMessages(cx);
          return;
        }
        for (const row of rows) {
          if (this.items.some(r => r.key === row.key && r.updated === row.updated && r.id === row.id))
            this.snippets.set(row.key, latest?.[row.key] ?? null);
        }
        cx.notify();
        // The user may have scrolled during this batch. Recheck the
        // viewport after layout instead of draining a queue of stale reads.
        this.queueMessages(cx);
      });
    };
    if (delay) this.snippetTimer = cx.timer.after(delay, load);
    else load(cx);
  }

  // The viewport reports window pixels and the scroll handle uses logical
  // pixels. This lookup is only a hint. The native item key decides each click.
  pointerHit(event, buffer = 0) {
    const view = this.scroll.viewport_size();
    const bounds = event.bounds, pos = event.local_position;
    if (!pos || !bounds?.height || !view.height || this.menu || this.expanded ||
        pos.x >= bounds.width - 10 || pos.y < 0 || pos.y >= bounds.height) return;
    const y = pos.y * (view.height + 2 * buffer) / bounds.height - buffer;
    let bottom = -this.scroll.offset().y;
    for (let i = 0; i < this.rows.length; i++) {
      bottom += this.heights[i];
      if (bottom > y) return this.rows[i].group ? null : { row: this.rows[i], middle: bottom - this.heights[i] / 2 };
    }
  }

  cancelHover(cx) {
    this.hoverTimer?.cancel();
    this.wheelFrame?.cancel();
    if ((this.hoverCard || this.actionKey) && cx) cx.notify();
    this.wheelFrame = this.hoverTimer = this.hoverEvent = this.waitingRow = null;
    this.hoverCard = this.hoverKey = this.hoverMiddle = this.actionKey = null;
  }

  showGlance({ row, middle }, cx) {
    this.hoverKey = row.key;
    this.hoverMiddle = middle;
    if (this.hoverCard?.key === row.key && this.hoverCard.middle === middle) return;
    this.hoverCard = { key: row.key, middle };
    cx.notify();
  }

  wheel(event, cx) {
    this.browsingUntil = Date.now() + 500;
    this.scroll.wheel(event, cx);
    // History shows snippets even when the pointer is over a date heading.
    if (this.mode === "history") this.queueMessages(cx, WHEEL_SETTLE);
    if (this.preview) return this.cancelHover(cx);
    if (!event.local_position) return this.cancelHover(cx);
    this.hoverRow(event, cx, true);
    // Some platforms apply the wheel offset at layout. Check the last
    // pointer once on the next frame without starting another read.
    if (this.hoverCard && !this.wheelFrame) {
      this.wheelFrame = cx.timer.after(16, cx => {
        this.wheelFrame = null;
        const hit = this.hoverEvent && this.pointerHit(this.hoverEvent);
        if (hit && this.hoverCard) this.showGlance(hit, cx);
      });
    }
  }

  hoverRow(event, cx, scrolling = false) {
    // A click owns the preview until another explicit action. Don't start
    // hover reads or warm a terminal jump while the user is reading.
    if (this.picker || messaging()) return this.cancelHover(cx);
    if (event.pressed_button) return;
    const hit = this.pointerHit(event);
    const key = hit?.row.key ?? null;
    if (this.preview) {
      if (this.actionKey !== key) { this.actionKey = key; cx.notify(); }
      return;
    }
    if (!scrolling && key === this.hoverKey && hit?.middle === this.hoverMiddle) {
      if (this.hoverEvent) this.hoverEvent = event;
      return;
    }
    if (!scrolling && !hit && !this.hoverCard) return this.cancelHover(cx);
    this.hoverTimer?.cancel();
    this.waitingRow = null;
    this.browsingUntil = Date.now() + 500;
    this.hoverKey = key;
    this.hoverMiddle = hit?.middle;
    this.hoverEvent = event;
    // Like VS Code's grouped hovers, only the first card waits. Once open,
    // update its content in this frame and debounce only the disk reads.
    if (this.hoverCard && hit) this.showGlance(hit, cx);
    const delay = scrolling ? WHEEL_SETTLE : this.hoverCard ? GLANCE_SETTLE : GLANCE_OPEN;
    const ticket = this.generation;
    this.hoverTimer = cx.timer.after(delay, cx => {
      if (!this.hoverEvent || this.closed || ticket !== this.generation) return;
      this.hoverTimer = null;
      // A wheel's offset can land a frame late. Recheck only the final
      // pointer after layout, before requesting any conversation data.
      const target = this.pointerHit(this.hoverEvent);
      this.hoverEvent = null;
      if (!target || this.preview || messaging()) return this.cancelHover(cx);
      this.showGlance(target, cx);
      const { row } = target;
      if (row.terminal || this.query) return;
      if (this.mode === "recent" && !row.match && needsSnippet(this.snippets, row.key)) this.queueMessages(cx, 0);
      this.hoverTimer = cx.timer.after(WARM_PAGE - delay, cx => {
        this.hoverTimer = null;
        this.warmRow(row, ticket, cx);
      });
    });
  }

  warmRow(row, ticket, cx) {
    if (!this.current(ticket) || this.hoverKey !== row.key || this.menu || this.starting) return;
    if (this.live.has(row.key)) {
      if (this.warmJump) return;
      const check = this.warmJump = prepareJump(this.where, identities(localTerminals()));
      cx.spawn(async () => {
        await check.task;
        if (this.warmJump === check) this.warmJump = null;
      });
      return;
    }
    if (this.prefetch) {
      this.waitingRow = row;
      return;
    }
    const task = this.prefetch = this.page(row);
    cx.spawn(async cx => {
      try { await task; } catch { /* Retry on click. */ }
      if (this.prefetch !== task) return;
      this.prefetch = null;
      const next = this.waitingRow;
      this.waitingRow = null;
      if (next && next !== row) this.warmRow(next, ticket, cx);
    });
  }

  // Keep at most four initial pages in memory. History date grouping creates
  // new row objects on rebuild, so match the conversation and its revision.
  page(row, start) {
    const req = { op: "preview", ...reference(row), start, query: this.query };
    if (start != null || this.query || this.live.has(row.key)) return this.reader.request(this.where, req);
    const cache = this.pages, key = row.key, old = cache.get(key);
    if (old && old.row.agent === row.agent && old.row.id === row.id && old.row.cwd === row.cwd &&
        old.row.updated === row.updated && Date.now() - old.at < 5000) return old.task;
    const entry = { row, at: Date.now() };
    entry.task = this.reader.request(this.where, req).catch(err => {
      if (cache.get(key) === entry) cache.delete(key);
      throw err;
    });
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > 4) cache.delete(cache.keys().next().value);
    return entry.task;
  }

  pressRow(event, cx) {
    this.browsingUntil = Date.now() + 500;
    const action = this.preview ? this.actionKey : this.hoverCard?.key;
    this.cancelHover(cx);
    this.pressed = null;
    if (this.starting) return;
    const hit = this.pointerHit(event, this.scroll.buffer), row = hit?.row;
    // Virtual rows cannot own handlers. Only arm the painted ellipsis here;
    // the native release key must still identify the same conversation.
    if (action && row?.key === action) {
      const scale = (this.scroll.viewport_size().height + this.scroll.buffer * 2) / event.bounds.height;
      const x = (event.bounds.width - event.local_position.x) * scale - ROW_PAD - META_GAP - this.meta(row).width;
      const y = event.local_position.y * scale - this.scroll.buffer - hit.middle;
      if (x >= 0 && x <= MORE_WIDTH && y >= -21 && y <= 2) {
        this.pressed = { menu: action };
        return;
      }
    }
    if (!row || row.terminal) return;
    if (!this.live.has(row.key)) {
      if (!this.query && row.key !== this.preview?.row.key)
        cx.spawn(async () => { try { await this.page(row); } catch { /* Retry on click. */ } });
      return;
    }
    // Begin a fresh check on press. Releasing elsewhere never focuses a
    // terminal, and long presses or changed identities require a new check.
    const refs = identities(localTerminals());
    if (this.warmJump?.signature === JSON.stringify(refs)) return;
    const press = this.pressed = { row, at: Date.now(), signature: JSON.stringify(refs) };
    const where = this.where;
    cx.spawn(async () => {
      try { press.task = read(where, { op: "running", terminals: refs }); await press.task; }
      catch { press.task = null; }
    });
  }

  pick(key, cx) {
    this.cancelHover();
    const press = this.pressed;
    this.pressed = null;
    if (press?.menu) {
      if (press.menu === key) this.openMenu(key, cx);
      return;
    }
    const row = this.rows.find(item => item.key === key);
    if (!row || this.starting) return;
    if (row.group) {
      if (key === "done") this.doneOpen = !this.doneOpen;
      else if (!this.folded.delete(key)) this.folded.add(key);
      this.preview = this.menu = this.click = null;
      this.rebuild();
      if (key === "done" && this.doneOpen) {
        this.scroll.scroll_to_item(this.rows.findIndex(r => r.key === "done"));
        if (this.more && this.missingDone && !this.loading) this.load(cx);
      }
      this.queueMessages(cx);
      cx.notify();
      return;
    }
    if (this.mode === "inbox") {
      if (this.current(this.generation)) actOnReport(key, "focus");
      cx.notify();
      return;
    }
    if (row.terminal) {
      if (!this.current(this.generation)) return;
      this.preview = this.click = this.error = null;
      try { launch(this.where, row, { address: row.terminal.address }, [row.terminal], this.root); }
      catch (err) { this.error = err.message; }
      cx.notify();
      return;
    }
    const now = Date.now();
    const target = this.live.get(key);
    if (target) {
      this.click = null;
      this.preview = null;
      return this.resume(row, cx, target.address, press);
    }
    if (this.click?.key === key && now - this.click.at < 400) {
      this.click = null;
      return this.resume(row, cx);
    }
    this.click = { key, at: now };
    if (this.preview?.row.key === key && this.preview.row.updated === row.updated) return this.previewFocus.focus();
    this.show(row, cx);
  }

  attach(attachments, cx, state) {
    if (!attachments.length || !this.current(this.generation)) return;
    const budget = draftBudget(this.where, attachments);
    if (budget.remaining < 0) {
      const warning = "Over by " + -budget.remaining + " characters. Shorten the draft or quote less.";
      if (state) state.warning = warning;
      else this.error = warning;
      return cx.notify();
    }
    if (state) {
      this.preview = null;
      this.expanded = false;
    }
    openOverlay({ mod: "loopy-sessions", kind: "dialog", modal: true, width: 520,
      props: { agentMessage: { attachments } } });
    cx.notify();
  }

  collect(row, cx) {
    const selected = new Map();
    if (this.query) return this.show(row, cx, undefined, selected);
    this.quoting = this.error = this.click = null;
    this.expanded = true;
    this.preview = { row, selected, visible: true, asSession: true };
    cx.notify();
  }

  addFromSession(state, cx, turn) {
    const ticket = this.generation;
    if (state.busy || !this.current(ticket)) return;
    const { row, selected } = state;
    const req = turn ? { op: "preview", ...reference(row), quote: "pair", ...turn }
      : { op: "reference", ...reference(row) };
    state.busy = true;
    state.warning = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await this.reader.request(this.where, req);
        if (!this.current(ticket) || this.preview !== state) return;
        if (turn) {
          const combined = new Map(selected);
          result.messages.forEach((msg, i) => {
            const index = result.start + i, prior = selected.get(index);
            const visible = state.page.messages[index - state.page.start];
            if (prior?.range) throw Error("Uncheck the excerpt before adding its whole turn.");
            if ((prior && prior.anchor !== msg.anchor) || (visible && visible.anchor !== msg.anchor))
              throw Error("Session changed. Select messages again.");
            combined.set(index, msg);
          });
          return this.attach(quotes(row, combined), cx, state);
        }
        const { grant, command } = result;
        const provider = agents[row.agent].label;
        const { token, ...snapshot } = grant;
        this.attach([{ label: provider + " · " + row.id.slice(0, 8), source: provider + " session",
          grant, command, origin: { row: reference(row), start: grant.count - 1, snapshot } }], cx, state);
      } catch (err) { state.warning = err.message; }
      finally {
        state.busy = false;
        if (this.preview === state) cx.notify();
      }
    });
  }

  expandMessage(state, index, msg, cx) {
    const { row, selected } = state, prior = selected.get(index);
    const origin = { row: reference(row), start: index, anchor: msg.anchor, offset: prior?.offset,
      range: prior?.range, match: prior?.range ? undefined : msg.match, matchLength: msg.matchLength };
    const request = req => this.reader.request(this.where, req);
    state.source = new SourceView(origin, request, () => { state.source = null; }, excerpt => {
      const combined = new Map(selected).set(index, excerpt);
      const budget = draftBudget(this.where, quotes(row, combined));
      if (budget.remaining < 0) return "Over by " + -budget.remaining + " characters. Select less text.";
      selected.set(index, excerpt);
      state.warning = null;
    });
    state.source.open(cx);
  }

  latestReply(row, cx) {
    const ticket = this.generation;
    if (!this.current(ticket) || this.quoting) return;
    this.error = null;
    this.quoting = row;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const page = await this.reader.request(this.where, { op: "preview", ...reference(row), quote: "latest" });
        if (!this.current(ticket) || this.quoting !== row) return;
        const reply = page.messages?.[0];
        if (reply?.role !== "assistant" || !reply.text?.trim()) this.error = "No assistant reply available.";
        else this.attach(quotes(row, new Map([[page.start, { ...reply, anchor: page.anchor }]])), cx);
      } catch (err) {
        if (this.current(ticket)) this.error = err.message;
      } finally {
        if (this.quoting === row) { this.quoting = null; cx.notify(); }
      }
    });
  }

  listFooter() {
    return this.more && !this.loading && (this.mode === "history" || this.query) ? 25 : 0;
  }

  show(row, cx, start, selected) {
    const ticket = this.generation;
    this.cancelHover();
    if (!selected) this.previewFocus.focus();
    this.quoting = null;
    const index = this.rows.findIndex(item => item.key === row.key);
    const bottom = this.heights.slice(0, index + 1).reduce((n, h) => n + h, 0) - this.scroll.offset().y;
    const footer = this.listFooter();
    const { list } = splitLayout(this.bodyHeight || this.scroll.viewport_size().height, this.listRatio, this.heights, footer);
    const moved = !this.preview && bottom > list - footer;
    const state = this.preview = { row, visible: true, moved, selected };
    if (selected) this.expanded = true;
    this.error = null;
    if (moved && index >= 0) this.scroll.scroll_to_item(index, "center");
    cx.spawn(async cx => {
      try {
        state.page = selected ? await this.reader.request(this.where, {
          op: "preview", ...reference(row), start, query: this.query, quote: "select",
        }) : await this.page(row, start);
        if (selected && this.preview === state) {
          // An append is fine. Never let a shifted history index silently
          // change which message was checked on an earlier page.
          state.page.messages.forEach((msg, offset) => {
            const prior = selected.get(state.page.start + offset);
            if (prior && (prior.role !== msg.role || (prior.anchor ? prior.anchor !== msg.anchor : prior.text !== msg.text))) {
              selected.clear();
              state.warning = "Session changed. Select the messages again.";
            }
          });
        }
      } catch (err) { state.error = err.message; }
      if (this.current(ticket) && state === this.preview) cx.notify();
    });
    cx.notify();
  }

  resume(row, cx, jumpTo = null, press = null) {
    const ticket = this.generation, where = this.where;
    if (!this.current(ticket) || this.starting || (!jumpTo && this.recent?.key === row.key && Date.now() < this.recent.until)) return;
    const before = localTerminals();
    this.starting = row.key;
    this.error = null;
    cx.spawn(async cx => {
      try {
        // A single click can only navigate. The CLI may have switched
        // sessions in place since the badge was drawn, even under the same PID.
        if (jumpTo) {
          const refs = identities(before);
          const signature = JSON.stringify(refs);
          const samePress = press?.row === row && Date.now() - press.at < 160 && press.signature === signature;
          const warm = this.warmJump;
          this.warmJump = null;
          let result = warm?.signature === signature ? await warm.confirm() : null;
          if (!result && this.current(ticket))
            result = await (samePress && press.task || read(where, { op: "running", terminals: refs }));
          if (!this.current(ticket)) return;
          const current = liveRows([row], before, result.running || {}, where.windows).get(row.key);
          if (current?.address !== jumpTo) {
            this.watch = null;
            return this.show(row, cx);
          }
          launch(where, row, { address: jumpTo }, before, this.root);
          return;
        }
        const result = await read(where, { op: "resume", ...reference(row), terminals: identities(before) });
        if (!this.current(ticket) || this.preview?.row.key !== row.key) return;
        launch(where, row, result, before, this.root);
        this.recent = { key: row.key, until: Date.now() + 3500 };
      } catch (err) {
        if (this.current(ticket)) this.error = err.message;
      } finally {
        this.starting = null;
        if (!this.closed) cx.notify();
      }
    });
    cx.notify();
  }

  header(t) {
    if (this.mode === "inbox") return h_flex().pl(12).pr(6).h(32).flex_none().items_center().gap(6)
      .child(div().font_semibold().text_size(13).child("Sessions"))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).text_size(12).child("All projects"))
      .when(this.pendingCount > 0, el => el.child(button(t, "sessions-next", "Next", () => nextPending(this.query, this.agent))
        .child(icon("chevron-right", 12)).tooltip(this.query || this.agent ? "Next matching pending agent" : nextHint())
        .accessibility_label("Next pending agent")));
    const project = this.listScope() === "project", next = project ? "all" : "project";
    const path = this.root || this.where.cwd || "";
    const label = project ? path.split(/[\\/]/).filter(Boolean).pop() || path : "All projects";
    return h_flex().pl(12).pr(6).h(32).flex_none().items_center().gap(2)
      .child(div().font_semibold().text_size(13).child("Sessions"))
      .child(div().flex_1())
      .when(!!this.where.cwd && !this.expanded, el => el.child(
        h_flex().id(this.mode === "recent" ? "sessions-scope" : "sessions-" + next)
          .h(24).min_w(0).max_w("55%").px(5).gap(5).items_center().rounded(4).cursor_pointer()
          .text_size(12).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(project ? path + " · Show all projects" : "Show current project · " + path)
          .on_click((_e, cx) => {
            if (this.mode === "recent") this.recentScope = next;
            else this.scope = next;
            this.search(cx);
            cx.notify();
          })
          .child(icon("folder", 14)).child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", 11))))
      .child(button(t, "refresh-sessions", svg("frame/settings/refresh.svg").size(14), cx => {
        this.historyPages.clear();
        this.reader.close();
        this.watch = this.recentPage = null; this.search(cx); cx.notify();
      }).tooltip("Refresh sessions"));
  }

  agentFilter(t) {
    const filter = () => svg("mods/file-explorer/filter.svg").size(14);
    const trigger = h_flex().id("sessions-filter-trigger").h(25).px(5).gap(4).items_center().rounded(5)
      .cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .when(this.picker || !!this.agent, el => el.bg(t.raised))
      .tooltip("Filter by agent · " + (agents[this.agent]?.label || "All agents")).accessibility_label("Filter by agent")
      .child(this.agent ? logo(this.agent, t) : filter()).child(icon("chevron-down", 10));
    const menu = v_flex().w(172).gap(1).bg(t.popover).text_color(t.foreground).p(4).rounded(6)
      .border_1().border_color(t.border).shadow_md();
    if (this.picker) for (const id of [null, ...Object.keys(agents)]) {
      menu.child(button(t, "filter-" + id, id ? logo(id, t) : filter(), cx => {
        this.picker = false;
        if (id !== this.agent) {
          this.agent = id;
          this.search(cx);
        }
        cx.notify();
      }, id === this.agent).gap(8)
        .child(div().flex_1().child(id ? agents[id].label : "All agents"))
        .when(id === this.agent, el => el.child(icon("check", 13).text_color(t.accent))));
    }
    return Popover.new("sessions-filter").anchor("top_right").open(!!this.picker)
      .on_open_change((open, cx) => {
        this.picker = open;
        this.menu = null;
        this.cancelHover();
        cx.notify();
      }).trigger(trigger).content(menu);
  }

  filters(t) {
    const tab = (mode, label) => {
      const selected = this.mode === mode;
      return h_flex().id("sessions-" + mode).h(31).px(this.narrow ? 1 : 3).gap(5).items_center().cursor_pointer()
        .text_size(13).text_color(selected ? t.foreground : t.muted)
        .hover(s => s.text_color(t.foreground))
        .when(selected, el => el.font_semibold().border_b(2).border_color(t.accent))
        .on_click((_e, cx) => {
          if (selected) return;
          this.mode = mode;
          this.search(cx);
          cx.notify();
        }).child(label)
        .when(mode === "inbox" && this.pendingCount > 0, el => el.child(
          h_flex().items_center().justify_center().h(16).min_w(16).px(4).rounded(8)
            .text_size(11).font_semibold().bg(t.raised).text_color(t.accent)
            .accessibility_label(this.pendingCount + " pending agents")
            .child(this.pendingCount > 99 ? "99+" : String(this.pendingCount))));
    };
    return v_flex().flex_none().px(10).pt(2).gap(4).pb(4)
      .child(h_flex().h(29).items_center().px(8).gap(7).rounded(5).bg(t.background)
        .border_1().border_color(t.input)
        .child(icon("search", 15).text_color(t.dim))
        .child(Input.new(this.input).flex_1().min_w(0).text_size(14).text_color(t.foreground))
        .when(!!this.input.value(), el => el.child(button(t, "sessions-clear", icon("x", 12), cx => {
          this.input.set_value(""); this.input.focus();
          if (this.query) this.search(cx); // set_value may already have fired change
          cx.notify();
        }))))
      .child(h_flex().items_center().gap(this.narrow ? 3 : 9).border_b(1).border_color(t.border)
        .child(tab("recent", "Recent")).child(tab("history", "History")).child(tab("inbox", "Inbox")).child(div().flex_1())
        .child(this.agentFilter(t)));
  }

  rowName(row, live) {
    return row.terminal ? row.title : live?.name || this.aliases[sessionId(row)] || row.title;
  }

  meta(row) {
    const live = row.terminal || this.live.get(row.key);
    const running = !!live && this.mode === "recent" && !this.query;
    const text = running ? live.address : row.when || (row.updated ? elapsed(row.updated) : "");
    // Keep the trailing columns fixed when the action appears next to them.
    const width = Math.max(22, text.length * 8) + (live ? 14 + META_GAP : 0);
    return { live, running, text, width };
  }

  row(t, row) {
    if (row.group) {
      const closed = row.key === "done" ? !this.doneOpen : this.folded.has(row.key);
      return h_flex().h(GROUP_HEIGHT).w_full().items_center().gap(6).px(8).rounded(4)
        .cursor_pointer().text_size(12.5).text_color(t.dim).hover(s => s.bg(t.hover))
        .child(icon(closed ? "chevron-right" : "chevron-down", 11))
        .child(div().min_w(0).truncate().font_semibold().text_color(t.muted).child(row.group))
        .child(div().flex_1().h(1).mx(4).bg(t.border))
        .when(row.count != null, el => el.child(div().text_size(12).child(String(row.count))));
    }
    const inbox = this.mode === "inbox";
    const active = (this.menu?.row.key || this.starting || this.preview?.row.key) === row.key || (inbox && row.terminal.focused);
    const { live, running, text, width } = this.meta(row);
    const folder = inbox ? row.project : row.cwd.split(/[\\/]/).filter(Boolean).pop() || row.cwd;
    const history = this.mode === "history";
    const flags = !row.terminal && (history || !!this.query || running);
    const last = this.snippets.get(row.key);
    const needsYou = live?.status === "blocked";
    const summary = row.match || (last ? (last.role === "user" ? "You · " : "") + last.text :
      running && needsYou ? "Needs you" : "");
    const name = this.rowName(row, live);
    let subtitle = inbox ? [folder, row.label, live.address].filter(Boolean).join(" · ") : summary || folder;
    if (this.pattern && !inbox && !this.pattern.test(name) && !this.pattern.test(subtitle)) {
      // The reader also matches the original title behind an alias, parent
      // directories and the session ID. Show what made this result match.
      subtitle = [row.title, row.cwd, row.id].find(s => s && this.pattern.test(s)) || subtitle;
    }
    const project = !inbox && folder && summary && subtitle === summary && this.listScope() === "all";
    return h_flex().h(ROW_HEIGHT).w_full().items_center().px(ROW_PAD).gap(8).rounded(5).cursor_pointer()
      .when(active, el => el.relative().bg(t.list_selection ?? t.selected)
        .child(div().absolute().left(0).top(3).bottom(3).w(2).rounded(1).bg(t.accent)))
      .when(!active, el => el.hover(s => s.bg(t.hover)))
      .child(h_flex().size(19).items_center().justify_center().flex_none().child(logo(row.agent, t)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(META_GAP).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(14).line_height("20px").text_color(t.foreground)
            .child(markedText(t, this.pattern, name)))
          .when(flags && this.done.has(sessionId(row)),
            el => el.child(icon("check", 12).text_color(t.dim)))
          .when(flags && this.pinned.has(sessionId(row)),
            el => el.child(icon("pin", 12).text_color(t.muted)))
          .when((this.preview ? this.actionKey : this.hoverCard?.key) === row.key, el => el.child(
            h_flex().flex_none().w(MORE_WIDTH).h(20).items_center().justify_center().rounded(4)
              .accessibility_label("More session actions").hover(s => s.bg(t.raised))
              .child(svg("mods/git-diff/more.svg").size(16).text_color(t.foreground))))
          .child(h_flex().flex_none().w(width).items_center().gap(META_GAP).justify_end()
            .when(history && !!live, el => el.child(indicator(t, live.status)))
            .child(div().flex_none().text_size(12).text_color(running ? t.muted : t.dim).child(text))
            .when(!history && !!live, el => el.child(indicator(t, live.status)))))
        .child(h_flex().min_w(0).items_center().text_size(12.5).line_height("17px")
          .when(!!project, el => el
            .child(div().min_w(0).max_w("35%").truncate().text_color(t.dim).child(folder))
            .child(div().flex_none().text_color(t.dim).child(" · ")))
          .child(div().flex_1().min_w(0).truncate().text_color(needsYou ? t.blocked : t.muted)
            .child(markedText(t, this.pattern, subtitle)))));
  }

  openMenu(key, cx) {
    const index = this.rows.findIndex(row => row.key === key);
    if (index < 0 || this.rows[index].group || this.starting) return;
    this.cancelHover();
    this.pressed = this.click = null;
    const row = this.rows[index], live = row.terminal || this.live.get(key);
    const y = this.heights.slice(0, index + 1).reduce((n, h) => n + h, 0) - this.scroll.offset().y;
    const bottom = this.scroll.viewport_size().height - (row.terminal ? 40 : live ? 170 : 144);
    this.menu = { row, live, top: Math.max(0, Math.min(y - 5, bottom)) };
    cx.notify();
  }

  contextMenu(t) {
    const { row, top, live } = this.menu;
    const entry = (id, glyph, label, action) => h_flex().id(id).h(26).px(7).gap(8).items_center()
      .rounded(4).cursor_pointer().hover(s => s.bg(t.hover)).child(icon(glyph, 14)).child(label)
      .on_click((_e, cx) => { cx.stop_propagation(); this.menu = this.click = null; action(cx); });
    const menu = v_flex().id("session-menu").absolute().top(top).right(10).w(184).bg(t.popover)
      .border_1().border_color(t.border).rounded(6).shadow_md().p(4).text_size(13)
      .on_mouse_down_out((_e, cx) => { this.menu = null; cx.notify(); });
    if (this.mode === "inbox") return menu.child(entry("inbox-toggle", row.acknowledged ? "clock" : "check",
      row.acknowledged ? "Return to Inbox" : "Mark as Handled", cx => {
        if (this.current(this.generation)) actOnReport(row.key, row.acknowledged ? "restore" : "acknowledge");
        cx.notify();
      }));
    const done = this.done.has(sessionId(row));
    const pinned = this.pinned.has(sessionId(row));
    const delegate = cx => {
      if (!this.current(this.generation)) return;
      const initiator = { ...(row.terminal ? { agent: row.agent } : reference(row)),
        address: live.address, pid: live.pid, created: live.created,
        foreground: live.foreground?.pid, name: this.rowName(row, live) };
      const agentMessage = { initiator, links: {} };
      for (const item of this.items) {
        const terminal = this.live.get(item.key);
        if (terminal && terminal.address !== live.address) agentMessage.links[terminal.address] = reference(item);
      }
      openOverlay({ mod: "loopy-sessions", kind: "dialog", modal: true, width: 520, props: { agentMessage } });
      cx.notify();
    };
    return menu
      .when(!row.terminal, el => el.child(entry("session-preview", "file-text", "Preview", cx => this.show(row, cx)))
        .child(entry("session-attach", "plus", "Add to Agent…", cx => this.collect(row, cx)))
        .child(entry("session-latest", "plus", "Add Latest Reply", cx => this.latestReply(row, cx))))
      .when(!!live, el => el.child(entry("session-delegate", "branch", "Delegate…", delegate)))
      .when(!row.terminal, el => el
        .child(entry("session-pin", pinned ? "pin-off" : "pin", pinned ? "Unpin" : "Pin",
          cx => this.mark(row, cx, "pin")))
        .child(entry("session-toggle", done ? "clock" : "check", done ? "Restore to Recent" : "Move to Done",
          cx => this.mark(row, cx))));
  }

  glance(t, row) {
    const last = this.snippets.get(row.key);
    const name = this.rowName(row, this.live.get(row.key));
    const text = this.mode === "inbox" ? (row.acknowledged ? "Right-click to return to Inbox" : "Right-click to mark as handled")
      : row.match || (last && last.text !== name ? (last.role === "user" ? "You · " : "") + last.text : "");
    return v_flex().id("session-glance").gap(6).p(12).w(316).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .child(h_flex().gap(6).items_center().flex_none()
        .child(logo(row.agent, t))
        .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).font_semibold().text_size(14).child(name)))
      .when(!!text, el => el.child(div().max_h(72).overflow_hidden()
        .whitespace_normal().text_size(13).line_height("18px").text_color(t.muted).child(text)))
      .child(div().truncate().text_size(12).text_color(t.dim).child(row.project || row.cwd || row.terminal?.address || ""));
  }

  list(t, glance) {
    const rows = this.rows;
    const empty = this.loading ? (this.query ? "Searching…" : "Loading…")
      : this.error ? "" : this.query || this.agent ? "No matching sessions" : this.mode === "inbox" ? "Inbox is empty" : "No sessions";
    return v_flex().flex_1().min_h(0).px(5)
      .child(div().id("sessions-viewport").relative().flex_1().min_h(0)
        .on_size_change((_size, cx) => { if (!this.preview?.drag) this.queueMessages(cx); })
        .on_hover((inside, cx) => {
          this.overList = inside;
          if (!inside) this.cancelHover(cx);
        })
        .on_mouse_move((e, cx) => this.hoverRow(e, cx))
        .on_scroll_wheel((e, cx) => this.wheel(e, cx))
        .on_mouse_up("left", (_e, cx) => this.queueMessages(cx))
        .when(!rows.length, el => el.child(div().px(10).pt(14).text_size(13).text_color(t.dim).child(empty)))
        .when(rows.length > 0, el => el.child(this.scroll.list(rows, row => this.row(t, row),
          (e, cx) => this.pressRow(e, cx), (key, cx) => this.pick(key, cx),
          (key, _e, cx) => this.openMenu(key, cx))))
        .when(!!glance, el => {
          // Anchor the heading so a late or longer summary grows downwards.
          const top = Math.max(0, Math.min(this.hoverCard.middle - 44, this.scroll.viewport_size().height - 150));
          return el.child(div().id("session-glance-anchor").absolute().right(-12).top(top)
            .transition("top", { duration: 40, easing: "ease-out" })
            .child(Popup.new("sessions-glance", div().size(1)).anchor("top_left")
              .content(this.glance(t, glance))));
        })
        .when(!!this.menu, el => el.child(this.contextMenu(t))))
      .when(!!this.listFooter(), el => el.child(button(t, "session-more", "Show more", cx => {
        if (!this.loading) { this.load(cx); cx.notify(); }
      })));
  }

  collectView(t, state) {
    if (state.source) return state.source.render(t).flex_1().px(10).py(6);
    const { row, page, selected, asSession, busy } = state;
    const attachments = quotes(row, selected);
    const { size, limit, remaining } = draftBudget(this.where, attachments);
    const control = (id, label, fn, active) => button(t, "session-" + id, label, cx => {
      if (!state.busy) fn(cx);
    }, active);
    const go = start => cx => this.show(row, cx, start, selected);
    const title = this.rowName(row, this.live.get(row.key)) || agents[row.agent].label;
    const tab = (name, session) => control("mode-" + name.toLowerCase(), name, cx => {
      if (!session && !page && !state.error && asSession) return this.show(row, cx, undefined, selected);
      state.asSession = session;
      state.warning = null;
      cx.notify();
    }, !!asSession === session);
    const warning = state.warning || (!asSession && remaining < 0 && "Over by " + -remaining + " characters");
    return v_flex().id("session-collector").flex_1().min_h(0).min_w(0).px(10).py(6).gap(6)
      .child(h_flex().flex_none().items_center().gap(3)
        .child(tab("Session", true)).child(tab("Messages", false)).child(div().flex_1())
        .child(button(t, "session-close", icon("x", 13), cx => {
          this.preview = this.click = null; this.expanded = false; cx.notify();
        }).tooltip("Close")))
      .child(h_flex().flex_none().items_center().gap(6)
        .child(logo(row.agent, t))
        .child(div().min_w(0).flex_1().font_semibold().truncate().tooltip(title).child(title)))
      .when(!!warning, el => el.child(div().text_size(12).text_color(t.blocked).child(warning)))
      .when(!!asSession, el => el.child(v_flex().id("session-scope").flex_1().min_h(0).gap(10).overflow_y_scrollbar().py(4)
        .child(div().text_size(12).text_color(t.muted).truncate().tooltip(row.cwd).child(row.cwd))
        .child(div().line_height("20px").child("Let the agent look up this conversation as needed."))
        .child(div().text_size(13).text_color(t.muted).line_height("19px")
          .child("Read-only access expires 30 minutes after adding. New messages stay private."))
        .child(h_flex().flex_none().child(control("add-reference", busy ? "Preparing…" : "Add session",
          cx => this.addFromSession(state, cx), true)))))
      .when(!asSession, el => el
        .child(h_flex().flex_none().items_center().gap(5)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(remaining < 0 ? t.blocked : t.muted)
            .tooltip("Includes draft text, attachments and formatting").child(size + " / " + limit))
          .child(control("collect", busy ? "Reading…" : "Add (" + selected.size + ")",
            cx => this.attach(attachments, cx, state), !!selected.size && remaining >= 0)))
        .child(v_flex().id("session-pick-" + row.key + "-" + page?.start).flex_1().min_h(0).gap(8)
          .overflow_y_scrollbar().pr(6).py(3)
          .when(!page?.total, list => list.child(div().text_color(t.muted).child(state.error || (page ? "No messages" : "Loading…"))))
          .when(page?.earlier != null, list => list.child(control("earlier", "Earlier messages", go(page.earlier))))
          .children((page?.messages || []).map((msg, i) => {
            const index = page.start + i, picked = selected.get(index);
            const excerpt = picked?.range && picked.text;
            const text = excerpt || msg.snippet || msg.text;
            const author = msg.role === "user" ? "You" : agents[row.agent].label;
            const expand = cx => this.expandMessage(state, index, msg, cx);
            return v_flex().flex_none().w_full().gap(1)
              .child(v_flex().id("session-select-" + index).gap(4).p(6).rounded(5)
                .when(!!picked, cell => cell.bg(t.selected))
                .cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => {
                  if (state.busy) return;
                  if (!picked && msg.unavailable) return expand(cx);
                  if (!selected.delete(index)) {
                    if (remaining < 0) return;
                    selected.set(index, msg);
                  }
                  state.warning = null;
                  cx.notify();
                })
                .child(h_flex().gap(5).items_center().text_size(12).font_semibold()
                  .text_color(msg.role === "user" ? t.accent : t.muted)
                  .child(icon(picked ? "check" : msg.unavailable ? "file-text" : "plus", 12))
                  .child(div().truncate().child(author + " #" + (index + 1) + (excerpt ? " · Excerpt" : ""))))
                .child(div().w_full().text_size(14).line_height("20px").child(text.length > 602 ? text.slice(0, 600) + "…" : text)))
              .child(h_flex().gap(2).items_center().flex_wrap()
                .child(control("open-" + index, "Open", expand).tooltip("Read the full message or quote a selection"))
                .when(msg.role === "assistant" && index > 0, bar => bar.child(control("pair-" + index, "Add turn",
                  cx => this.addFromSession(state, cx, { start: index, anchor: msg.anchor }))
                  .tooltip("Add this question and reply with the checked messages"))));
          }))
          .when(page?.later != null, list => list.child(control("later", "Later messages", go(page.later))))));
  }

  // The preview or its grip can cover the original row between presses.
  // Keep that double-click on the conversation, not the new control.
  secondPress(preview, e, cx) {
    preview.secondPress = preview.moved && e.click_count === 2 &&
      this.click?.key === preview.row.key && Date.now() - this.click.at < 400;
    if (!preview.secondPress) return false;
    this.click = null;
    cx.stop_propagation();
    this.resume(preview.row, cx);
    return true;
  }

  splitter(t, layout) {
    const preview = this.preview, drag = preview.drag;
    const resize = (y, done, cx) => {
      if (this.preview !== preview || drag !== preview.drag || this.expanded) return;
      if (y != null && layout?.space) {
        const target = drag.list + (y - drag.y) / drag.zoom;
        const { list, space } = splitLayout(this.bodyHeight, target / layout.space);
        if (!done && list === layout.list) return;
        if (space && list !== layout.list) this.listRatio = list / space;
      }
      if (done) {
        preview.drag = null;
        this.queueMessages(cx);
      }
      cx.notify();
    };
    return h_flex().id("session-split").h(GRIP_HEIGHT).relative().flex_none().items_center().justify_center()
      .cursor_row_resize().tooltip("Drag to resize · Double-click to reset")
      .on_mouse_down("left", (e, cx) => {
        if (this.secondPress(preview, e, cx)) return;
        cx.stop_propagation();
        if (e.click_count > 1) {
          this.listRatio = undefined;
          preview.drag = null;
        } else if (layout?.space) {
          preview.drag = { y: e.position.y, list: layout.list, zoom: Number(settings()?.zoom) || 1 };
        }
        cx.notify();
      })
      .when(!!drag, el => el.on_window_mouse_move((e, cx) => {
        if (e.pressed_button === "left") resize(e.position.y, false, cx);
        else resize(null, true, cx);
      }).on_window_mouse_up("left", (e, cx) => resize(e.position.y, true, cx)))
      .child(div().absolute().left(0).right(0).h(1).bg(drag ? t.accent : t.border))
      .child(h_flex().px(6).bg(t.canvas).child(div().w(34).h(3).rounded(2).bg(drag ? t.accent : t.dim)));
  }

  details(t) {
    const preview = this.preview;
    if (preview.selected) return this.collectView(t, preview);
    const { row, page, error } = preview;
    const done = this.done.has(sessionId(row));
    const title = this.rowName(row, this.live.get(row.key)) || agents[row.agent].label;
    const expand = this.expanded ? "collapse" : "expand";
    const go = start => cx => this.show(row, cx, start);
    const close = cx => {
      this.preview = this.click = null;
      this.expanded = false;
      cx.notify();
    };
    const control = (id, label, action, active) => button(t, id, label, (cx, e) => {
      if (!preview.secondPress || e.click_count !== 2) action(cx);
    }, active);
    return v_flex().id("session-details").flex_1().min_h(0).min_w(0).px(12).pt(3).pb(6).gap(5)
      .track_focus(this.previewFocus)
      .on_key_down((e, cx) => {
        if (e.key !== "escape" || messaging()) return;
        cx.stop_propagation();
        if (this.menu) { this.menu = null; cx.notify(); }
        else close(cx);
      })
      .on_mouse_down("left", (e, cx) => {
        this.previewFocus.focus();
        this.secondPress(preview, e, cx);
      })
      .child(h_flex().gap(2).items_center().flex_none()
        .child(logo(row.agent, t))
        .child(div().id("session-preview-title").flex_1().mx(5).truncate().min_w(0).text_size(14).font_semibold()
          .tooltip(agents[row.agent].label + " · " + title).child(title))
        .child(control("session-resume", this.starting ? "Opening…" : "Resume", cx => this.resume(row, cx), true)
          .tooltip("Resume or focus the running terminal"))
        .child(control("session-mark", icon(done ? "clock" : "check", 14), cx => this.mark(row, cx)).px(4)
          .tooltip(done ? "Restore to Recent" : "Move to Done"))
        .child(control("session-expand", svg("mods/loopy-sessions/" + expand + ".svg").size(14),
          cx => { this.expanded = !this.expanded; cx.notify(); }).px(4).tooltip(this.expanded ? "Collapse preview" : "Expand preview"))
        .child(control("session-close", icon("x", 14), close).px(4).tooltip("Close preview (Esc)")))
      .child(h_flex().items_center().gap(6).flex_none().h(22).text_size(12).text_color(t.dim)
        .child(icon("folder", 13))
        .child(div().id("session-cwd").flex_1().min_w(0).truncate().text_ellipsis_middle().tooltip(row.cwd).child(row.cwd))
        .child(control("session-preview-attach", icon("plus", 13), cx => {
          if (this.preview === preview && !this.starting) this.collect(row, cx);
        }).px(4).h(22).text_color(t.accent).text_size(12).accessibility_label("Add to Agent")
          .child("Add to Agent")))
      .child(div().flex_none().h(1).bg(t.border))
      .child(v_flex().id("session-" + row.key + "-" + page?.start).flex_1().min_h(0).gap(12)
        .overflow_y_scrollbar().pr(6).py(5)
        .when(!page || !page.total, el => el.child(div().text_color(t.muted).child(error || (page ? "No messages" : "Loading…"))))
        .when(page?.earlier != null, el => el.child(control("session-earlier", "Earlier messages", go(page.earlier))))
        .children((page?.messages ?? []).map(msg => {
          return v_flex().flex_none().gap(3).w_full()
            .child(h_flex().gap(6).items_center().text_size(12.5).font_semibold()
              .text_color(msg.role === "user" ? t.accent : t.muted)
              .child(msg.role === "user" ? "You" : agents[row.agent].label))
            .child(div().w_full().text_size(14).line_height("21px").child(msg.text));
        }))
        .when(page?.later != null, el => el.child(control("session-later", "Later messages", go(page.later)))));
  }

  render(cx) {
    if (this.draftButton) return this.draftButton.render(theme());
    if (this.message) return this.message.render(theme());
    if (this.delegations?.overlay) return this.delegations.dialog(theme(), cx);
    if (this.names) {
      if (!checking()) this.names.observe(cx);
      return div();
    }
    this.sync(cx);
    const t = theme();
    if (!this.where) return div();
    if (this.where.remote) return div().p(14).text_size(13).text_color(t.muted).child("Select a local project to browse sessions.");
    if (this.mode === "inbox") this.rebuild();
    else {
      this.observe(cx);
      this.scheduleRefresh(cx);
    }
    if ((this.hoverCard || this.hoverEvent) && messaging()) this.cancelHover();
    const card = !this.expanded && this.mode === "recent" && !this.query &&
      this.delegations.card(t, cx, this.where, this.watch?.terminals || []);
    const glance = !this.menu && !this.preview && this.hoverCard && this.rows.find(r => r.key === this.hoverCard.key);
    const split = !this.expanded && this.preview?.visible;
    const layout = split && this.bodyHeight
      ? splitLayout(this.bodyHeight, this.listRatio, this.heights, this.listFooter()) : null;
    return v_flex().id("loopy-sessions").size_full().min_h(0).min_w(0).text_size(14).text_color(t.foreground)
      .child(this.header(t))
      .when(!this.expanded, el => el.child(this.filters(t)))
      .when(!!card, el => el.child(card))
      .when(!!this.quoting, el => el.child(div().px(12).py(5).text_size(12).text_color(t.muted).child("Reading reply…")))
      .when(!!this.error, el => el.child(div().px(12).py(5).text_size(13).text_color(t.blocked).child(this.error)))
      .child(v_flex().id("session-body").flex_1().min_h(0).min_w(0)
        .on_size_change(({ width, height }, cx) => {
          const zoom = Number(settings()?.zoom) || 1;
          const narrow = width / zoom < 266;
          const changed = this.narrow !== narrow || (split && this.bodyHeight !== height / zoom);
          this.narrow = narrow;
          this.bodyHeight = height / zoom;
          if (changed) cx.notify();
        })
        .when(!this.expanded, el => el.child(this.list(t, glance)))
        .when(!!split, el => el.child(this.splitter(t, layout)))
        .when(!!this.preview?.visible, el => el.child(v_flex().min_h(0).min_w(0).overflow_hidden()
          .when(!layout, pane => pane.flex_1())
          .when(!!layout, pane => pane.flex_none().h(layout.details))
          .child(this.details(t)))));
  }
}
