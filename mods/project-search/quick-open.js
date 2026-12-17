import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { checking, closeOverlay, focused, keys, nextCommand, notify, openOverlay, settings, shared, theme } from "herdr";
import { loadFileIcons, fileIcon, isLight } from "./file-icons.js";
import { openEditor, position } from "./jump.js";
import { matches, parseLocation, relativePath } from "./quick-files.js";
import { sh } from "./sh.js";

const ROW = 30;
const glyph = name => svg("mods/workspace-chrome/" + name + ".svg");
const under = (root, path) => (root.endsWith("/") ? root : root + "/") + path;

// The existing keyboard listener lives for the layout's lifetime. Only keep
// paths (no contents) in its own storage, separately for Windows and each WSL.
export class RecentFiles {
  constructor() {
    this.key = "recent:" + JSON.stringify(settings().wsl || null);
    try { this.files = JSON.parse(localStorage.getItem(this.key) || "[]"); } catch {}
    this.files = Array.isArray(this.files) ? this.files.filter(f => typeof f?.path === "string") : [];
  }

  observe(tab, cx) {
    const file = shared("file-editor.shown")?.[tab];
    if (!file?.path || (this.files[0]?.path === file.path && this.files[0].on === file.on)) return;
    this.files = [file, ...this.files.filter(f => f.path !== file.path || f.on !== file.on)].slice(0, 60);
    if (this.pending) return;
    this.pending = true;
    cx.spawn(async cx => {
      await cx.sleep(0);
      this.pending = false;
      localStorage.setItem(this.key, JSON.stringify(this.files));
    });
  }

  open({ cwd, on }) {
    const source = focused();
    if (!cwd || !source?.tab) return notify({ title: "Open a project to search its files" });
    const recent = this.files.filter(f => f.on === on).map(f => f.path);
    openOverlay({ mod: "project-search", kind: "dialog", width: 612, height: 364,
      props: { quickOpen: { tab: source.tab, pane: source.pane, cwd, on, recent } } });
  }
}

// NUL-delimited paths, never shell-expand the user's query. Git for Windows
// includes sh, find and head even when rg is absent. Stop below exec's 8 MiB.
const LIST = [
  'if command -v rg >/dev/null 2>&1; then',
  '  rg --files --hidden --no-config --no-messages --null --path-separator / -g "!.git" -g "!node_modules" -g "!.venv" -g "!__pycache__" -g "!.cache"',
  'elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
  '  git --no-optional-locks ls-files --cached --others --exclude-standard -z',
  'else',
  '  find . -type d \\( -name .git -o -name node_modules -o -name .venv -o -name __pycache__ -o -name .cache \\) -prune -o -type f -print0',
  'fi | head -c 6291456',
].join("\n");

export async function listFiles(cwd, on) {
  const result = await sh(["-c", LIST], { cwd, on, timeout: 12000 });
  if (result.code !== 0) throw Error(result.stderr.trim() || "Could not list files");
  const paths = result.stdout.split("\0");
  const cut = Boolean(paths.pop());
  const files = new Set();
  for (const path of paths) {
    const name = path.replace(/^\.\//, "");
    if (name && !name.includes("\uFFFD")) files.add(name);
  }
  return { files: [...files].sort(), cut };
}

// A warm list is shown immediately, then checked against the current checkout.
// Keep just one listing in memory and never serialize it into Herdr's state.
let lastList;
let bound;
function bind(cx) {
  const signature = JSON.stringify(keys());
  if (bound === signature) return;
  cx.bind_keys(["up", "down"].map(keystroke => ({
    keystroke, action: "project-search.quick-" + keystroke, context: "mod == project-search > QuickOpen > Input",
  })));
  bound = signature;
}

export default class QuickOpen {
  init({ quickOpen, overlay }, cx, top) {
    this.id = overlay;
    this.target = quickOpen;
    this.wsl = !quickOpen.on && settings().wsl;
    this.input = InputState.new({ placeholder: "Go to File…" });
    this.scroll = VirtualListScrollHandle.new();
    this.rows = [];
    this.at = 0;
    this.version = 0;
    this.loading = true;
    this.input.on("change", (_e, cx) => {
      this.submit = false;
      this.moved = false;
      this.filter(cx);
    });
    this.input.on("submit", () => {
      if (this.filtering || this.waitForList()) this.submit = true;
      else this.pick(this.rows[this.at]);
    });
    bind(cx);
    this.input.focus();
    if (checking()) return;
    cx.spawn(async cx => {
      for (;;) {
        const key = await nextCommand();
        if (key === "quick-up" || key === "quick-down") {
          const n = this.rows.length;
          if (!n || this.filtering) continue;
          this.moved = true;
          this.at = (this.at + (key === "quick-up" ? -1 : 1) + n) % n;
          this.scroll.scroll_to_item(this.at);
          cx.notify();
        }
      }
    });
    cx.spawn(async cx => { this.icons = await loadFileIcons(); cx.notify(); });
    cx.spawn(async cx => {
      const { cwd, on } = quickOpen;
      this.root = await top(cwd, on) || cwd;
      const key = JSON.stringify([this.wsl, on, this.root]);
      this.recent = quickOpen.recent.map(path => relativePath(path, this.root, this.wsl)).filter(Boolean);
      this.warm = lastList?.key === key;
      this.files = this.warm ? lastList.files : this.recent;
      if (this.files.length) this.filter(cx);
      try {
        const { files, cut } = await listFiles(this.root, on);
        this.files = files;
        this.cut = cut;
        lastList = { key, files };
        if (this.recent.length) {
          const live = new Set(files);
          this.recent = this.recent.filter(path => live.has(path));
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loading = false;
      this.filter(cx, true);
    });
  }

  // During a cold start the initial list is only the user's recent files.
  // Don't let an early Enter choose a fuzzy match before an exact hit arrives.
  waitForList() {
    return this.loading && (!this.rows.length || (!this.moved && !this.warm && !!this.input.value()));
  }

  filter(cx, refresh = false) {
    if (!this.files) return;
    const loc = parseLocation(this.input.value());
    const query = relativePath(loc.path, this.root, this.wsl);
    const version = ++this.version, keep = refresh && this.moved && this.rows[this.at];
    this.filtering = true;
    cx.spawn(async cx => {
      const pause = async () => { await cx.sleep(0); return version === this.version; };
      const rows = query === null ? [] : await matches(this.files, query, this.recent, pause);
      if (!rows || version !== this.version) return;
      this.rows = rows;
      this.at = keep ? Math.max(0, rows.indexOf(keep)) : 0;
      this.select = position(loc.line, loc.column);
      this.filtering = false;
      this.scroll.scroll_to_item(this.at);
      cx.notify();
      if (this.submit && !this.waitForList()) {
        this.submit = false;
        this.pick(rows[this.at]);
      }
    });
  }

  pick(path) {
    if (!path || this.filtering || this.closed) return;
    this.closed = true;
    closeOverlay(this.id);
    openEditor(this.target, under(this.root, path), this.target.on, this.select);
  }

  row(t, path, selected) {
    const at = path.lastIndexOf("/");
    const icon = this.icons ? image(fileIcon(this.icons, under(this.root, path), { light: isLight(t.background) }))
      : glyph("file-text").text_color(t.muted);
    return h_flex().w_full().h(ROW).px(9).gap(9).items_center().rounded(5).cursor_pointer()
      .bg(selected ? t.selected : t.popover).hover(s => s.bg(t.hover))
      .child(icon.size(16).flex_none())
      .child(div().min_w(0).truncate().text_size(13).text_color(t.foreground).child(path.slice(at + 1)))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(at < 0 ? "" : path.slice(0, at)))
      .when(this.recent.includes(path), e => e.child(glyph("clock").size(12).text_color(t.dim)));
  }

  render(cx) {
    if (bound !== JSON.stringify(keys())) cx.spawn(async cx => { await cx.sleep(0); bind(cx); });
    const t = theme(), rows = this.rows, at = this.at;
    const empty = this.loading ? "Searching…" : this.error || "No matching files";
    return v_flex().id("quick-open").key_context("QuickOpen").size_full().min_h(0).p(10).gap(7).bg(t.popover)
      .child(h_flex().h(35).flex_none().items_center().px(10).gap(8).rounded(6).bg(t.background).border_1().border_color(t.accent)
        .child(glyph("search").size(15).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_color(t.foreground).text_size(13)))
      .child(div().flex_1().min_h(0).relative()
        .child(div().absolute().inset_0().child(rows.length
          ? v_virtual_list("quick-files", rows.length, ROW, i => rows[i],
            range => rows.slice(range.start, range.end).map((path, i) => this.row(t, path, range.start + i === at)))
            .size_full().track_scroll(this.scroll).on_item_click(path => this.pick(path))
          : div().p(8).truncate().text_size(12).text_color(t.muted).child(empty)))
        .when(rows.length > 0, el => el.child(Scrollbar.vertical("quick-files").viewport_from_layout().absolute().inset_0())))
      .when(this.cut, el => el.child(div().px(8).text_size(11).text_color(t.muted).child("File list truncated. Open a smaller folder.")));
  }
}
