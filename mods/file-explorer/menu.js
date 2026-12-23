// The panel's right-click menu, opened as a popup with props { menu: { root, on, path, dir,
// project, repo, tab, diff, history, selection, selected } }. `path` (under root) is the file or folder clicked, null for the header or
// the room under the list. `project` is the repo's top folder, else the panel's own; `repo` only the former.
// `diff` names a changed file by its own checkout root and Git-relative path, and `history` a
// file git has, the same way. `selection` ([{ path, dir }], two or more): the rows selected,
// when the one right-clicked is one of them. On the background, `selected` holds explicit
// selection paths. Directory actions always use the folder shown.
// ↑/↓ move, Enter runs, Esc closes. Drawn like Herdr's own menu.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { appHome, props, closeOverlay, notify, openOverlay, readTextFile, theme, run, window } from "herdr";
import * as ops from "./ops.js";
import * as external from "./external-apps.js";
import { askToDelete } from "./confirm.js";
import { openTerminal } from "./open-terminal.js";

const MOD = "file-explorer";
const DIFF = "git-diff";
const ROW = 26;
const ICON = {
  agent: "mods/workspace-chrome/plus.svg",
  settings: "mods/workspace-chrome/settings.svg",
  open: `mods/${MOD}/open.svg`, trash: `mods/${MOD}/trash.svg`, copy: `mods/${MOD}/copy.svg`,
  cut: `mods/${MOD}/cut.svg`, file: `mods/${MOD}/file-plus.svg`, folder: "mods/workspace-chrome/folder-plus.svg",
  rename: "mods/workspace-chrome/square-pen.svg", duplicate: "mods/workspace-chrome/layers.svg", reveal: "mods/workspace-chrome/folder.svg",
  history: "mods/workspace-chrome/clock.svg", add: "mods/workspace-chrome/files.svg", diff: "mods/workspace-chrome/git-compare.svg",
  graph: "mods/workspace-chrome/git-branch.svg", terminal: "mods/workspace-chrome/terminal.svg",
};

// Both the terminal and Ctrl+V use the clicked directory, or the parent of a file.
const directoryOf = ({ path, dir }) => !path ? "" : dir ? path : ops.parent(path);

// Rows: { label, icon, act(cx), rule? (a line above) } and { section, rule? } (a heading, not a choice).
function rows(m, apps, diffInstalled, localCopy) {
  const out = [];
  const agent = paths => ({ label: "Add to Agent…", icon: "agent", act: () => {
    // Keep explicitly selected descendants even when a parent was also
    // selected. This action passes paths only and never walks a folder.
    const dirs = new Set(m.directories ?? m.selection?.filter(e => e.dir).map(e => e.path));
    const attachments = [];
    let length = 0;
    for (const path of paths) {
      const dir = !path || dirs.has(path) || (m.dir && path === m.path);
      const full = path ? ops.under(m.root, path) : m.root;
      const source = (dir ? "Folder · " : "File · ") + full;
      length += source.length + 2;
      if (length > 12000) return notify({ level: "warning", title: "Paths exceed 12,000 characters. Select fewer items." });
      const name = full.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
      attachments.push({ label: name ? name + (dir ? "/" : "") : full, source });
    }
    openOverlay({ mod: "loopy-sessions", kind: "dialog", width: 520, modal: true,
      props: { agentMessage: { attachments } } });
  } });
  const opening = target => external.choices(apps, target).map(({ id, label, checking }) => {
    const act = () => ops.request({ op: "open", app: id, repo: m.repo, on: m.on, ...target });
    return { label, icon: external.isReveal(id) ? "reveal" : "open",
      ...(checking ? { ready: checking.then(app => app && act) } : { act }) };
  });
  // The panel opens the file picker after the popup closes.
  const add = (to) => ({ label: "Add Files…", icon: "add", act: () => ops.request({ op: "pick", root: m.root, on: m.on, to }) });
  const naming = (n) => openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 214, props: { naming: { root: m.root, on: m.on, ...n } } });
  // `into`: the folder, under root, the new file or folder is made in ("": root itself).
  const create = (into) => [
    { label: "New File…", icon: "file", act: () => naming({ into, make: "file" }) },
    { label: "New Folder…", icon: "folder", act: () => naming({ into, make: "folder" }) },
  ];
  // A text copy supersedes Cut. Let the panel serialize it with any
  // pending file write. Otherwise copy synchronously from the popup.
  const copyPath = (paths, relative, rule) => ({
    label: relative ? "Copy Relative Path" : "Copy Path", icon: "copy", rule,
    act: cx => m.transfer
      ? ops.request({ op: "copy-path", root: m.root, on: m.on, paths, relative })
      : ops.copyPaths(cx, m.root, paths, relative),
  });
  const share = ops.canShare(m.on);
  const windows = share && window()?.platform === "windows";
  const transfer = paths => {
    if (!paths.length) return [];
    const copy = { label: "Copy", icon: "copy", key: windows && "Ctrl+C",
      act: () => ops.request(paths.length === 1
        ? { op: "clip", root: m.root, on: m.on, from: paths[0] }
        : { op: "clip", root: m.root, on: m.on, paths }) };
    if (!windows) return [copy];
    return [{ label: "Cut", icon: "cut", key: "Ctrl+X",
      act: () => ops.request({ op: "cut", root: m.root, on: m.on, paths }) }, copy];
  };
  // Keep the same row and keyboard position when Shift changes its action.
  const remove = items => {
    const permanent = () => askToDelete(m.root, m.on, items);
    const row = { icon: "trash", rule: true };
    if (!ops.canTrash(m.on)) return { ...row, label: "Delete Permanently…", act: permanent };
    const destination = "Move to " + ops.trashName(ops.under(m.root, items[0].path));
    const act = () => ops.request(items.length === 1
      ? { op: "trash", root: m.root, on: m.on, from: items[0].path }
      : { op: "trash", root: m.root, on: m.on, paths: items.map(i => i.path) });
    if (!ops.canShiftDelete(m.on)) return { ...row, label: destination, act };
    return { ...row, label: "Delete", act, permanent, key: "Del",
      tip: destination + "\nShift + Delete to permanently delete" };
  };
  // Several rows selected (`paths`, two or more, in the order drawn): what can be done to all of
  // them at once. Nothing that takes one item (Rename, Open Diff, the apps). Their paths are
  // copied as text, all of them; what goes on the file clipboard or away is `selection`
  // ([{ path, dir }]), where a folder's own contents are left out: they go with it.
  if (m.paths?.length > 1) {
    const paths = m.paths, outer = m.selection ?? paths.map(path => ({ path, dir: false }));
    out.push({ section: `${paths.length} items` });
    if (share) out.push(...transfer(outer.map(i => i.path)));
    out.push(copyPath(paths, false, share && outer.length > 0), copyPath(paths, true));
    if (!m.on) out.push(agent(paths));
    if (outer.length) out.push(remove(outer));
    return out;
  }
  const path = m.path || "", folder = !path || Boolean(m.dir);
  const abs = path ? ops.under(m.root, path) : m.root;
  const into = directoryOf(m);
  out.push({ section: ops.base(abs) || abs });
  function group(...items) {
    if (!items.length) return;
    if (!out.at(-1).section) items[0].rule = true;
    out.push(...items);
  }

  if (folder) group(...create(into), ...(share ? [add(into)] : []));
  const open = opening({ path: abs, dir: folder });
  if (m.tab) open.push({ label: "Open in Integrated Terminal", icon: "terminal",
    act: () => openTerminal(into ? ops.under(m.root, into) : m.root, m.on, m.tab) });
  group(...open);

  const checkout = m.diff?.root ?? m.history?.root ?? m.repo;
  if (checkout && m.tab && diffInstalled) {
    const git = [];
    if (!folder && m.diff) git.push({
      label: "Open Diff", icon: "diff",
      act: () => ops.openPane(DIFF, m.tab, { ...m.diff, on: m.on ?? null, source: { kind: "work" } }),
    });
    if (!folder && m.history) git.push({
      label: "Open History", icon: "history",
      act: () => ops.openPane(DIFF, m.tab, { root: m.history.root, on: m.on ?? null, source: { kind: "history", path: m.history.path } }),
    }, {
      label: "Git Blame", icon: "history",
      act: () => openOverlay({ mod: DIFF, kind: "dialog", width: 0.8, height: 0.78, props: { blame: { ...m.history, on: m.on ?? null, tab: m.tab } } }),
    });
    git.push({
      label: "Git Graph", icon: "graph",
      act: () => ops.openPane(DIFF, m.tab, { root: checkout, on: m.on ?? null, source: { kind: "graph" } }),
    });
    group(...git);
  }

  // Never use the tree root or the auto-highlighted first row as an item.
  const paths = path ? [path] : m.selected ?? [];
  const items = path ? [{ path, dir: m.dir }] : m.selection ?? [];
  const one = paths.length === 1 ? items[0] : null;
  if (!path && paths.length) group({ section: one ? `Selected · ${one.path}` : `${paths.length} selected` });
  if (!m.on) group(agent(paths.length ? paths : [""]));
  if (share) group(...transfer(items.map(item => item.path)));
  const targets = paths.length ? paths : [""];
  group(copyPath(targets, false), copyPath(targets, true));
  if (one) group(
    { label: "Rename…", icon: "rename", act: () => naming({ path: one.path }) },
    { label: "Duplicate", icon: "duplicate", act: () => ops.request({ op: "copy", root: m.root, on: m.on, from: one.path, dir: one.dir }) },
  );
  if (items.length) group(remove(items));
  if (m.on && !folder && localCopy === abs) {
    const local = app => ops.request({ op: "open", app, path: abs, dir: false, on: null, localCopy: true });
    group(
      { section: "Local copy on this Mac" },
      { label: "Open with Default App", icon: "open", act: () => local("default") },
      { label: "Reveal in Finder", icon: "reveal", act: () => local("reveal") },
    );
  }
  // Opening the repo is distinct only when the panel shows a subfolder.
  if (!path && m.project && m.project !== m.root) {
    const project = opening({ path: m.project, dir: true });
    if (project.length) group({ section: `Project · ${ops.base(m.project)}` }, ...project);
  }
  if (!path && apps?.settingsInstalled) group({ label: "Configure external apps…", icon: "settings",
    act: () => run("mod.open", { name: "powertools-settings" }) });
  return out;
}

// Shared by the Files panel and its short-lived popups. Cache capabilities
// only: the paths, actions and selected row always belong to one popup.
const desktop = {}, git = {};
function prepare(cache, cx, read) {
  if (Date.now() < cache.until || (cache.pending && !cache.task?.is_done())) return;
  cache.pending = true;
  cache.task = cx.spawn(async () => {
    try {
      const value = await read();
      if (value == null) return; // No desktop window yet. Retry on hover or open.
      cache.value = value;
      cache.until = Date.now() + 30000;
    } catch {
      // Keep any previous result and retry on a later visit.
      cache.until = Date.now() + 1000;
    } finally {
      cache.pending = false;
    }
  });
}

export default class Menu {
  static preload(cx, on, checkGit = true) {
    if (checkGit) prepare(git, cx, async () => (await readTextFile(`${appHome()}/mods/${DIFF}/mod.json`)) != null);
    if (!on && window()?.platform) prepare(desktop, cx, () => external.load(on,
      desktop.value ? undefined : preview => { desktop.value ??= preview; }));
  }

  init(cx) {
    this.at = 0;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.handle.focus();
    const menu = props()?.menu ?? {};
    this.shift = Boolean(menu.shift);
    const multi = menu.paths?.length > 1;
    const checkGit = !multi && menu.tab && (menu.diff || menu.history || menu.repo);
    const local = !multi && !menu.on;
    const copy = {};
    const noPlatform = () => !menu.on && !window()?.platform;
    const deferDesktop = local && noPlatform();
    if (!multi) Menu.preload(cx, menu.on, Boolean(checkGit));
    if (menu.on && menu.path && !menu.dir && !menu.paths) {
      const path = ops.under(menu.root, menu.path);
      prepare(copy, cx, async () => await ops.hasLocalCopy(path) ? path : false);
    }
    const publish = cx => {
      // File Explorer and the default file association are built into Windows.
      // A slow third-party launcher probe must not suppress them.
      const builtin = local && window()?.platform === "windows" ? { platform: "windows", desktop: true, apps: [] } : null;
      this.list = rows(menu, local ? desktop.value ?? builtin : null, checkGit && git.value, copy.value);
      this.choices = this.list.filter(row => row.act);
      // Only enable a verified launcher in its original slot. Keep the
      // highlighted action even when its index in the keyboard order changes.
      for (const row of this.list) if (row.ready) cx.spawn(async cx => {
        const act = await row.ready;
        if (!act) return;
        const current = this.choices[this.at];
        row.act = act;
        this.choices = this.list.filter(item => item.act);
        this.at = this.choices.indexOf(current);
        cx.notify();
      });
    };
    // A warm menu is synchronous. On the first click only, wait briefly for
    // the full list. Late probes can never move an action under the pointer.
    const cold = cache => cache.pending && cache.value === undefined;
    // A new window may not have a platform in init. Never publish a
    // permanent-only local menu while its trash capability is unknown.
    const waiting = () => (local && cold(desktop)) || (checkGit && cold(git)) || cold(copy);
    if (!noPlatform() && !waiting()) return publish(cx);
    cx.spawn(async cx => {
      const deadline = Date.now() + 400;
      while (noPlatform() && Date.now() < deadline) await cx.sleep(16);
      if (noPlatform()) {
        const overlay = props()?.overlay;
        if (overlay) closeOverlay(overlay);
        return;
      }
      // init can precede the very first window. Probe once it exists,
      // keeping the original deadline and a stable row layout.
      if (deferDesktop) Menu.preload(cx, menu.on, false);
      while (waiting() && Date.now() < deadline) await cx.sleep(16);
      publish(cx);
      cx.notify();
    });
  }

  render() {
    const p = props() ?? {};
    const updateShift = (e, cx) => {
      const shift = Boolean(e.modifiers.shift);
      if (this.shift === shift) return;
      this.shift = shift;
      cx.notify();
    };
    // Paste is shortcut-only, even while the desktop actions are loading.
    const pasteKey = (e, cx) => {
      const mod = e.modifiers;
      if (e.key !== "v" || !mod?.control || mod.shift || mod.alt || mod.platform) return false;
      cx.stop_propagation();
      const m = p.menu;
      if (e.is_held || !m?.root || (m.paths?.length && !m.path) ||
          window()?.platform !== "windows" || !ops.canShare(m.on)) return true;
      const request = { op: "paste", root: m.root, on: m.on, to: directoryOf(m) };
      closeOverlay(p.overlay);
      ops.request(request);
      return true;
    };
    if (!this.list) return div().id("menu").track_focus(this.handle)
      .on_modifiers_changed(updateShift)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(p.overlay);
        else pasteKey(e, cx);
      });
    const t = theme();
    const { list, choices } = this;
    // `cx`: the click's or the key's, for what is done at once (the clipboard's text).
    const choose = (r, e, cx) => {
      // The modifier on the actual click/key wins over a stale painted frame.
      const act = r.permanent && e?.modifiers?.shift ? r.permanent : r.act;
      closeOverlay(p.overlay);
      act(cx);
    };
    const draw = (r, i) => {
      const danger = r.permanent && this.shift;
      return v_flex()
        .flex_none()
        .when(Boolean(r.rule), (el) => el.child(div().mx(7).my(3).h(1).bg(t.border)))
        .child(r.section
          ? div().px(8).pt(3).pb(4).text_size(11).text_color(t.dim).truncate().child(r.section)
          : h_flex()
            .id(`mi-${i}`)
            .h(ROW)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .text_color(danger ? t.ansi1 : t.foreground)
            .when(choices[this.at] === r, (el) => el.bg(t.selected))
            .when(!r.act, el => el.opacity(0.42))
            .when(Boolean(r.act), el => el.hover(s => s.bg(t.hover)).on_click((e, cx) => choose(r, e, cx)))
            .when(Boolean(r.tip), el => el.tooltip(danger ? "Permanently delete after confirmation" : r.tip))
            .child(svg(ICON[r.icon]).size(14).flex_none().text_color(danger ? t.ansi1 : t.muted))
            .child(div().flex_1().min_w(0).truncate().child(danger ? "Delete Permanently" : r.label))
            .when(Boolean(r.key && !danger), el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(r.key))));
    };
    const long = list.reduce((h, r) => h + (r.rule ? 7 : 0) + (r.section ? 24 : ROW), 10) > 620;
    const items = list.map(draw);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .on_modifiers_changed(updateShift)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (pasteKey(e, cx)) return;
        if (e.key === "down") this.at = (this.at + 1) % choices.length;
        else if (e.key === "up") this.at = (this.at + choices.length - 1) % choices.length;
        else if (e.key === "enter") { if (choices[this.at]) choose(choices[this.at], e, cx); }
        else if (e.modifiers?.control && !e.modifiers.shift && !e.modifiers.alt && !e.modifiers.platform &&
            (e.key === "x" || e.key === "c")) {
          // Hidden actions must not fall through to the tree or terminal.
          cx.stop_propagation();
          const item = choices.find(r => r.key === "Ctrl+" + e.key.toUpperCase());
          if (item && !e.is_held) choose(item, e, cx);
          return;
        }
        else if (e.key === "delete" && !e.modifiers?.alt && !e.modifiers?.control && !e.modifiers?.platform) {
          const remove = choices.find(r => r.permanent);
          cx.stop_propagation();
          if (remove && !e.is_held) choose(remove, e, cx);
          return;
        }
        else if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        if (long && (e.key === "up" || e.key === "down")) this.scroll.scroll_to_item(list.indexOf(choices[this.at]));
        cx.notify();
      })
      .children(long ? [v_flex().id("menu-rows").h(610).overflow_y_scrollbar().track_scroll(this.scroll).children(items)] : items);
  }
}
