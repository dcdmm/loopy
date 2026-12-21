import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle, Editor, EditorState } from "gpui-base";
import { closeOverlay, props, run, settings, theme, updates, window } from "herdr";
import { DEFAULT_EXCLUDES, readExcludes, validatePattern } from "./exclude.js";
import { formatSettings, parseSettings, readSettings, saveSettings, settingsPath } from "./exclude-store.js";
import { manageTrash } from "./ops.js";
import { TrashPanel } from "./trash-panel.js";
import { HerdrSettings } from "./herdr-settings.js";

// Keep one sidebar across Loopy's draft and Herdr's immediate settings.
const sections = [
  ["look", "Look", "palette"], ["keyboard", "Keyboard", "keyboard"],
  ["machines", "Machines", "server"], ["alerts", "Alerts", "bell"],
  ["updates", "Updates", "refresh"], ["privacy", "Privacy", "shield"],
];

function displayPath() {
  const path = settingsPath();
  if (window()?.platform !== "windows") return path;
  return path.replace(/\//g, "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
}

// Accept a copied settings entry with its leading comment or a plain JSON object.
const isMap = text => /^(\{\s*["}]|(?:\/\/[\s\S]*?)?"files\.exclude"\s*:)/.test(text);
function importRules(text) {
  const source = text.replace(/^(?:\/\/[\s\S]*?)?"files\.exclude"\s*:\s*/, "").replace(/,$/, "");
  const parsed = JSON.parse(source.replace(/,\s*}$/, "}"));
  const rules = Object.hasOwn(parsed, "files.exclude") ? parsed["files.exclude"] : parsed;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) throw Error();
  return new Map(Object.entries(rules));
}

export class ExcludeDialog {
  init(cx) {
    this.section = "files";
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Add pattern, e.g. **/*.log" });
    this.input.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.apply(cx));
    this.load(cx);
  }

  load(cx) {
    this.leaveTrash();
    this.section = "files";
    this.busy = true;
    this.error = null;
    this.reloadable = false;
    cx.spawn(async cx => {
      try {
        const raw = await readSettings();
        if (this.closed) return;
        this.original = raw;
        this.initial = this.buffer = raw ?? formatSettings(null, readExcludes());
        this.input.set_value("");
        this.editing = null;
        try {
          this.loadList(this.buffer);
          this.input.focus();
        } catch (err) {
          // Keep the actual text available for repair. Never replace a
          // malformed settings file with the defaults on open.
          this.showJson(this.buffer);
          this.error = err.message;
          this.reloadable = true;
        }
      } catch (err) {
        this.error = String(err.message ?? err);
        this.reloadable = true;
      } finally {
        this.busy = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  loadList(text) {
    const { map, enabled, policy } = parseSettings(text);
    this.policy = policy;
    this.rules = new Map(Object.entries(map));
    this.enabled = enabled;
    this.buffer = text;
    this.json = false;
  }

  showJson(text) {
    if (!this.editor) {
      this.editor = EditorState.new({ language: "json", value: text, font_family: settings().font_family,
        font_size: 13, folding: false, soft_wrap: true, tab_size: 2 });
      this.editor.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    } else this.editor.set_value(text);
    this.json = true;
    this.editor.focus();
  }

  close() {
    this.closed = true;
    this.leaveTrash();
    this.herdr?.dispose();
    this.input?.release();
    this.editor?.release();
    this.scroll?.release();
  }

  clear(cx) {
    this.editing = this.error = null;
    this.input.set_value("");
    this.input.focus();
    cx.notify();
  }

  apply(cx) {
    if (this.busy || this.json) return false;
    const pattern = this.input.value().trim();
    const fail = message => { this.error = message; cx.notify(); return false; };
    let next;
    if (isMap(pattern)) {
      try { next = importRules(pattern); }
      catch { return fail("Invalid files.exclude JSON"); }
    } else if (pattern) {
      if (this.rules.has(pattern) && pattern !== this.editing) return fail("Pattern already exists");
      next = this.editing
        ? new Map([...this.rules].map(([key, on]) => [key === this.editing ? pattern : key, on]))
        : new Map(this.rules).set(pattern, true);
    } else return fail("Enter a pattern");
    if (next.size > 64) return fail("Up to 64 patterns");
    for (const [key, on] of next) {
      const error = validatePattern(key);
      if (error) return fail(error);
      if (typeof on !== "boolean") return fail("Each pattern needs true or false");
    }
    this.rules = next;
    this.scroll.scroll_to_item(Math.max(0, [...next.keys()].indexOf(pattern)));
    this.clear(cx);
    return true;
  }

  // List and JSON share one draft, including unrelated JSON keys. Only
  // an explicit Save may write it, against the snapshot loaded on open.
  hasEdits() {
    if (this.buffer === undefined) return false;
    if (this.json) return this.editor.value() !== this.initial;
    return !!this.trashPanel?.invalid() || this.input.value().trim() !== (this.editing ?? "") ||
      formatSettings(this.buffer, Object.fromEntries(this.rules), this.enabled, this.trashPanel?.validate() ?? this.policy) !== this.initial;
  }

  draft(cx, includePolicy = false) {
    if (this.json) {
      const text = this.editor.value();
      parseSettings(text);
      return text;
    }
    const policy = this.trashPanel?.validate() ?? this.policy;
    if ((this.input.value().trim() || this.editing) && !this.apply(cx)) return null;
    return formatSettings(this.buffer, Object.fromEntries(this.rules), this.enabled, policy, includePolicy);
  }

  changeView(json, cx, section = this.section) {
    if (this.busy || this.mutating || this.buffer === undefined || (!!this.json === json && section === this.section)) return;
    try {
      const text = this.draft(cx, json && section === "trash");
      if (text === null) return;
      this.error = null;
      this.leaveTrash();
      this.section = section;
      if (json) this.showJson(text);
      else {
        this.loadList(text);
        if (section === "trash") {
          this.trashPanel = new TrashPanel(this);
          this.trashDistro = settings()?.wsl;
          this.trashAvailable = window()?.platform === "windows" && Boolean(this.trashDistro);
          this.handle.focus();
          if (this.trashAvailable) this.refreshTrash(cx);
        } else this.input.focus();
      }
    } catch (err) { this.error = err.message; }
    cx.notify();
  }

  leaveTrash() {
    this.trashPanel?.close();
    this.trashPanel = this.trashListing = this.trashMessage = null;
    this.trashLoading = false;
  }

  setPolicy(key, value, cx) {
    this.policy[key] = value;
    this.error = null;
    cx.notify();
  }

  restoreItem(item, cx) {
    if (this.trashListing?.items.includes(item)) this.refreshTrash(cx, undefined, "restore", item);
  }

  emptyTrash(cx) {
    const snapshot = this.trashListing?.snapshot;
    if (snapshot) this.refreshTrash(cx, 1, "empty", { snapshot });
  }

  refreshTrash(cx, page = this.trashListing?.page ?? 1, action, data) {
    if (this.trashLoading || !this.trashPanel || !this.trashAvailable) return;
    const panel = this.trashPanel, distro = this.trashDistro;
    this.trashLoading = true;
    this.mutating = Boolean(action);
    this.trashMessage = null;
    cx.spawn(async cx => {
      let message, listing;
      try {
        if (action) {
          try {
            await manageTrash(action, data, distro);
            message = action === "empty" ? "Trash emptied" : "Restored to " + data.path;
          } catch (err) { message = String(err.message ?? err); }
        }
        if (this.trashPanel !== panel) return;
        listing = await manageTrash("list", { page }, distro);
      } catch (err) { message = message || String(err.message ?? err); }
      if (this.trashPanel !== panel) return;
      this.trashListing = listing ?? null;
      this.trashMessage = message;
      this.mutating = this.trashLoading = false;
      cx.notify();
    });
    cx.notify();
  }

  save(cx) {
    if (this.busy || this.mutating) return;
    let text;
    try { text = this.draft(cx, this.section === "trash"); }
    catch (err) { this.error = err.message; return cx.notify(); }
    if (text === null) return;
    this.busy = true;
    const overlay = props().overlay;
    cx.spawn(async cx => {
      try {
        await saveSettings(text, this.original);
        if (!this.closed) closeOverlay(overlay);
      } catch (err) {
        this.busy = false;
        this.reloadable = true;
        this.error = String(err.message ?? err);
        if (!this.closed) cx.notify();
      }
    });
    cx.notify();
  }

  row(t, pattern, enabled, index) {
    const editing = this.editing === pattern;
    return h_flex().id("rule-" + index).h(32).flex_none().items_center().px(5).gap(6).rounded(5)
      .when(editing, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .child(h_flex().id("toggle-" + index).size(24).items_center().justify_center().cursor_pointer()
        .tooltip(enabled ? "Disable pattern" : "Enable pattern")
        .on_click((_e, cx) => { this.rules.set(pattern, !enabled); cx.notify(); })
        .child(h_flex().size(15).rounded(4).items_center().justify_center().border_1()
          .border_color(enabled ? t.accent : t.input)
          .when(enabled, el => el.bg(t.accent).child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent_foreground)))))
      .child(div().id("edit-" + index).flex_1().min_w(0).truncate().cursor_pointer()
        .text_color(enabled ? t.foreground : t.dim).tooltip("Edit " + pattern)
        .on_click((_e, cx) => {
          this.editing = pattern;
          this.error = null;
          this.input.set_value(pattern);
          this.input.focus();
          this.input.set_selected_range({ start: 0, end: pattern.length });
          cx.notify();
        }).child(pattern))
      .child(h_flex().id("remove-" + index).size(24).items_center().justify_center().cursor_pointer()
        .text_color(t.dim).hover(s => s.text_color(t.blocked)).tooltip("Remove pattern")
        .on_click((_e, cx) => {
          this.rules.delete(pattern);
          if (editing) this.clear(cx);
          else cx.notify();
        }).child(svg("mods/file-explorer/trash.svg").size(14)));
  }

  openSection(section, cx) {
    if (this.busy || this.mutating) return;
    if (section === "files" || section === "trash") {
      if (this.herdr?.section) {
        this.herdr.select(null, cx);
        // Always rebuild Trash using the current distro, even after a
        // round trip through Machines. Leave malformed JSON editable.
        this.section = "files";
        if (this.buffer === undefined) return this.load(cx);
        (this.json ? this.editor : this.input).focus();
        cx.notify();
        if (section === "files") return;
      }
      return this.changeView(false, cx, section);
    }
    if (!this.herdr?.section && this.hasEdits()) {
      this.error = "Save or cancel changes before leaving.";
      return cx.notify();
    }
    this.leaveTrash();
    this.herdr ??= new HerdrSettings(this.handle, cx);
    this.herdr.select(section, cx);
    cx.notify();
  }

  navigation(t) {
    const { app, core, mode } = updates();
    const waiting = app.ready || (app.available && !(mode === "auto" && app.downloading)) || (core.ready && !core.managed);
    const item = (name, label, icon) => {
      const selected = name === (this.herdr?.section ?? this.section);
      return h_flex().id("settings-" + name).px(10).h(34).flex_none().items_center().gap(10).rounded(7)
        .when(selected, el => el.bg(t.raised))
        .when(!selected, el => el.cursor_pointer().hover(st => st.bg(t.hover)).on_click((_e, cx) => this.openSection(name, cx)))
        .child(svg(icon).size(15).text_color(selected ? t.accent : t.dim))
        .child(div().flex_1().text_size(13.5).text_color(selected ? t.foreground : t.muted).child(label))
        .when(name === "updates" && waiting, el => el.child(div().size(7).rounded_full().bg(t.accent)));
    };
    return v_flex().id("settings-sections").w(168).flex_none().h_full().min_h(0).overflow_y_scrollbar()
      .p(10).gap(2).border_r(1).border_color(t.border)
      .child(div().px(10).pt(6).pb(12).text_size(16).font_semibold().child("Settings"))
      .child(item("files", "Files", "mods/workspace-chrome/files.svg"))
      .child(item("trash", "WSL Trash", "mods/file-explorer/trash.svg"))
      .children(sections.filter(([id]) => id !== "keyboard" || window()?.platform === "macos")
        .map(([id, title, icon]) => item(id, title, "frame/settings/" + icon + ".svg")))
      .when(Boolean(this.herdr?.section), el => el.child(div().flex_1())
        .child(this.herdr.button(t, "st-feedback", "Send feedback", () => {
          closeOverlay(props().overlay);
          run("app.feedback");
        })));
  }

  list(t, button) {
    const action = isMap(this.input.value().trim()) ? "Import" : this.editing ? "Update" : "Add";
    return v_flex().flex_1().min_h(0).gap(10)
      .child(h_flex().h(34).flex_none().items_center().gap(8)
        .child(h_flex().h(34).flex_1().min_w(0).items_center().px(9).rounded(6).bg(t.background)
          .border_1().border_color(this.error ? t.blocked : t.input)
          .child(Input.new(this.input).flex_1().min_w(0).text_color(t.foreground))
          .when(Boolean(this.editing), el => el.child(h_flex().id("stop-edit").cursor_pointer()
            .tooltip("Cancel edit").on_click((_e, cx) => this.clear(cx))
            .child(svg("mods/workspace-chrome/x.svg").size(14).text_color(t.muted)))))
        .child(button(action, cx => this.apply(cx))))
      .child(v_flex().id("exclude-rules").flex_1().min_h(0).overflow_y_scrollbar().mode("hover")
        .track_scroll(this.scroll).p(5).border_1().border_color(t.border).rounded(7)
        .children([...this.rules].map(([pattern, enabled], i) => this.row(t, pattern, enabled, i)))
        .when(!this.rules.size, el => el.items_center().justify_center().text_color(t.dim).child("No patterns")))
      .child(h_flex().items_center().gap(9).h(26).flex_none()
        .child(h_flex().id("exclude-enabled").items_center().gap(8).cursor_pointer()
          .on_click((_e, cx) => { this.enabled = !this.enabled; cx.notify(); })
          .child(h_flex().rounded_full().items_center().w(32).h(18).px(2).bg(this.enabled ? t.accent : t.input)
            .when(this.enabled, el => el.justify_end()).child(div().size(14).rounded_full().bg(this.enabled ? t.accent_foreground : t.foreground)))
          .child(div().text_color(t.muted).text_size(12).child("Apply exclusions")))
        .child(div().flex_1())
        .child(div().id("exclude-Reset").cursor_pointer().text_size(12).text_color(t.muted).hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.rules = new Map(Object.entries(DEFAULT_EXCLUDES)); this.enabled = true; this.clear(cx); })
          .child("Reset to defaults")));
  }

  filesPanel(t, cancel) {
    const path = displayPath();
    const button = (label, action, primary = false) => h_flex().id("exclude-" + label).h(32).px(14)
      .items_center().justify_center().rounded(6).cursor_pointer().font_medium().text_size(12.5)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover(s => s.opacity(0.85)).on_click((_e, cx) => action(cx)).child(label);
    const tab = (name, json) => h_flex().id("exclude-" + name).rounded(5).px(12).h(26).items_center().cursor_pointer()
      .when(json === !!this.json, el => el.bg(t.raised))
      .text_size(12).text_color(json === !!this.json ? t.foreground : t.dim)
      .on_click((_e, cx) => this.changeView(json, cx)).child(name);
    const loaded = this.buffer !== undefined, trash = this.section === "trash";
    return v_flex().flex_1().h_full().min_w(0).min_h(0).p(22).gap(14)
      .child(h_flex().flex_none().items_center().h(30).gap(10)
        .child(div().flex_1().text_size(16).font_semibold().child(trash ? "WSL Trash" : "Files: Exclude"))
        .when(loaded, el => el.child(h_flex().p(2).rounded(6).bg(t.background)
          .child(tab(trash ? "Settings" : "List", false)).child(tab("JSON", true)))))
      .when(loaded && !this.busy, el => el.child(this.json
        ? Editor.new(this.editor).flex_1().min_h(0).bg(t.background)
        : trash ? this.trashPanel.render(t) : this.list(t, button)))
      .when(!loaded || this.busy, el => el.child(div().flex_1().text_color(t.muted)
        .child(this.busy ? (loaded ? "Saving…" : "Loading…") : "")))
      .when(Boolean(this.error), el => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
      .child(h_flex().h(32).flex_none().items_center().gap(8)
        .child(h_flex().id("exclude-path").gap(6).items_center().flex_1().min_w(0)
          .text_color(t.dim).cursor_pointer().hover(st => st.text_color(t.foreground))
          .tooltip("Copy path · " + path).on_click((_e, cx) => cx.write_to_clipboard(path))
          .child(svg("mods/file-explorer/copy.svg").size(13))
          .child(div().truncate().text_size(12).child("loopy/settings.json")))
        .when(this.reloadable && Boolean(this.error) && !this.busy, el => el.child(button("Reload", cx => this.load(cx))))
        .child(button("Cancel", cancel))
        .when(loaded && !this.busy, el => el.child(button("Save", cx => this.save(cx), true))));
  }

  render(cx) {
    const t = theme(), cancel = () => { if (!this.mutating) closeOverlay(props().overlay); };
    const page = this.herdr?.section ? this.herdr : null;
    const picking = Boolean(page?.picking || page?.machineEdit);
    return h_flex().id("loopy-settings").track_focus(this.handle).size_full().min_h(0)
      .bg(t.popover).text_color(t.foreground).text_size(13)
      .when(picking, el => el.on_action("overlay.close", (_e, cx) => page.dismissPicker(cx)))
      .on_key_down((e, cx) => {
        if (e.key === "escape" && picking) return page.dismissPicker(cx);
        if (e.key === "escape") { cx.stop_propagation(); cancel(); }
        if (!page && e.key === "s" && (e.modifiers?.control || e.modifiers?.platform) && this.buffer !== undefined) {
          cx.stop_propagation(); this.save(cx);
        }
      })
      .child(this.navigation(t)).child(page ? page.render(t, cx) : this.filesPanel(t, cancel));
  }
}
