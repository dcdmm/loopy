// The panel's right-click menu, opened as a popup with props { menu: { root, on, branch, head,
// remotes, hub, kind, … } }. `branch` is the one HEAD is on (null: detached) and `head` its
// commit, as the panel showed them; `remotes` the remotes' names; `hub` the repository's
// address on GitHub, or null. `kind` says what was clicked, and what else is there:
//   "commit": { sha, subject, branches?, selected?, run? }  run: its workflow run on GitHub;
//                                               selected: the other commit selected in the graph
//   "branch": { name, sha, upstream, remote, remoteBranch, ahead, behind, gone, pr? }
//   "remote": { name ("origin/x"), sha, remote, short, local }   local: a local branch has that name
//   "tag":    { name, sha, release? }
//   "stash":  { ref, sha, subject }
//   "file":   { path, mark, staged, work, both, untrackedOnly }  work: an uncommitted one (else a commit's);
//                                               both: it has staged changes and others
//   "work":   { staged, unstaged, untrackedOnly }  the counts; untrackedOnly describes the whole list
//   "repo":   {}                                the header
//   "repos":  { repos: [{ root, kind }], base, states }  the repositories to choose from; kind
//                                               is "around", "here" or "inside" (of `base`);
//                                               states: { root: how it stands } (main.js `stands`)
//   "writer": { writers: [{ id, label }], writer }   who writes commit messages
//   "checkouts": { name, places }   choose a space using this local branch
// ↑/↓ move, Enter runs, Esc closes. Drawn like Herdr's own menu.
//
// Nothing is run here (ops.js): a choice leaves a request for the panel, or opens a dialog
// that will.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, checking, exec, focused, notify, settings } from "herdr";
import { agentAttachment } from "./agent-context.js";
import { promptFor } from "./git-dialog.js";
import * as ops from "./ops.js";

const MOD = "git-diff";
const ROW = 31;
const ICON = {
  copy: `mods/${MOD}/copy.svg`, open: `mods/${MOD}/open.svg`, trash: `mods/${MOD}/trash.svg`, fetch: `mods/${MOD}/fetch.svg`,
  up: `mods/${MOD}/up.svg`, down: `mods/${MOD}/down.svg`, tag: `mods/${MOD}/tag.svg`, stash: `mods/${MOD}/stash.svg`,
  discard: `mods/${MOD}/discard.svg`, edit: `mods/${MOD}/edit.svg`, branch: "mods/workspace-chrome/git-branch.svg",
  history: "mods/workspace-chrome/clock.svg", graph: `mods/${MOD}/graph.svg`, write: `mods/${MOD}/write.svg`, folder: "mods/workspace-chrome/folder.svg", none: null, plus: "mods/workspace-chrome/plus.svg", minus: "mods/workspace-chrome/minus.svg", check: "mods/workspace-chrome/check.svg",
};
const short = (sha) => sha.slice(0, 7);

// A one-shot task outlives this popup. No patch or commit message is written
// to the panel's persisted request channel.
function addToAgent(menu, cx) {
  if (checking() || menu.on) return;
  const wsl = settings().wsl;
  const current = () => settings().wsl === wsl && (!menu.tab || focused()?.tab === menu.tab);
  if (!current()) return;
  cx.spawn(async () => {
    let item;
    try {
      item = await agentAttachment(menu, args => {
        if (!current()) throw Error();
        return exec("git", args, { cwd: menu.root, on: null });
      });
    } catch { item = { error: "Could not read the Git selection." }; }
    if (!current()) return;
    if (item.error) return notify({ title: item.error, level: "warning" });
    openOverlay({ mod: "loopy-sessions", kind: "dialog", modal: true, width: 520,
      props: { agentMessage: { attachments: [item] } } });
  }, { owner: null });
}

// How a repository of the "repos" list stands: its branch, a dot and the number of files
// changed, and how far it is ahead of its upstream and behind it.
const stands = (t, s) => h_flex().flex_none().gap(5).items_center().text_size(11).text_color(t.dim)
  .when(Boolean(s.branch), (e) => e.child(div().max_w(110).truncate().child(s.branch)))
  .when(Boolean(s.changes), (e) => e.child(h_flex().gap(3).items_center().text_color(t.blocked).child(div().w(6).h(6).rounded(3).bg(t.blocked)).child(String(s.changes))))
  .when(Boolean(s.ahead), (e) => e.child(div().child(`↑${s.ahead}`)))
  .when(Boolean(s.behind), (e) => e.child(div().child(`↓${s.behind}`)));

// Rows: { label, icon, act, state?, rule? (a line above) } and { section, rule? } (a heading, not a choice).
function rows(m) {
  const out = [];
  const agent = { label: "Add to Agent…", icon: "plus", act: cx => addToAgent(m, cx) };
  const at = { root: m.root, on: m.on };
  const ask = (r) => () => ops.request({ ...at, ...r });
  const copy = (label, text, rule) => ({ label, icon: "copy", rule, act: ask({ op: "copy", text }) });
  const web = (label, url, rule) => ({ label, icon: "open", rule, act: ask({ op: "url", url }) });
  const naming = (n) => () => openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 214, props: { naming: { ...at, ...n } } });
  const confirm = (c) => () => openOverlay({ mod: MOD, kind: "dialog", width: 440, height: c.request.op === "discard-all" ? 220 : 188, props: { confirm: c } });
  const review = (branch) => ({ label: "Review branch…", icon: "graph", act: ask({ op: "choose-review-base", branch, tab: m.tab }) });
  const origin = m.remotes?.includes("origin") ? "origin" : m.remotes?.[0] ?? null;
  const here = { branch: m.branch ?? null, refs: [["HEAD", m.head ?? null]] };
  const prompt = (label, icon, r) => ({ label, icon, act: () => promptFor({ ...at, expect: here, ...r }) });
  const question = (label, icon, detail, r) => ({ label: label + "…", icon,
    act: confirm({ title: label + "?", detail, button: label, request: { ...at, expect: here, ...r } }) });
  const submenu = (label, icon, kind) => ({ label, icon, act: ask({ op: "tools", kind }) });
  const revision = (op, name, detail) => question(name, "branch", detail, { op, sha: m.sha });
  const inGraph = (rule) => ({ label: "Show in Graph", icon: "graph", rule, act: ask({ op: "show", sha: m.sha }) });
  const discardAll = (rule) => ({
    label: "Discard All…", icon: "discard", rule,
    act: confirm({
      title: "Discard all changes in this repository?",
      detail: m.untrackedOnly
        ? "Only untracked files are present. If included, they can be recovered from Stashes. Ignored files stay untouched."
        : "Staged and unstaged changes go into one recovery stash. Untracked files stay unless included below. Ignored files stay untouched.",
      button: "Discard All",
      untrackedOnly: m.untrackedOnly,
      request: { ...at, op: "discard-all", expect: { ...here, refs: [["HEAD", m.head ?? null]] } },
    }),
  });

  if (m.kind === "commit") {
    out.push({ section: `${short(m.sha)}  ${m.subject ?? ""}` });
    out.push(copy("Copy Commit ID", m.sha), copy("Copy Subject", m.subject ?? ""));
    if (!m.on) out.push(agent);
    const branches = [...new Set(m.branches)];
    if (branches.length === 1) out.push(copy("Copy Branch Name", branches[0]));
    else for (const name of branches) out.push({ ...copy(`Copy ${name}`, name), tip: name });
    // What changed between the commit selected in the graph and this one, opened in Git Diff.
    if (m.selected && m.selected !== m.sha) out.push({ label: "Compare with Selected Commit", icon: "graph", rule: true,
      act: ask({ op: "compare", sha: m.sha, with: m.selected, selectedOlder: m.selectedOlder, tab: m.tab }) });
    // At the commit HEAD is on, a new branch can be switched to without touching a file.
    out.push({ label: "New Branch Here…", icon: "branch", rule: true, act: naming({ what: "branch", at: m.sha, go: m.sha === m.head }) });
    out.push({ label: "New Tag Here…", icon: "tag", act: naming({ what: "tag", at: m.sha }) });
    if (m.sha !== m.head) out.push(
      revision("cherry-pick", "Cherry-Pick", `Apply ${short(m.sha)} as a new commit on the current branch.`),
      revision("detach", "Check Out Commit", `Switch to detached HEAD at ${short(m.sha)}.`));
    out.push(revision("revert", "Revert Commit", `Create a commit that reverses ${short(m.sha)}.`));
    if (m.hub) out.push(web("Open Commit on GitHub", `${m.hub}/commit/${m.sha}`, true));
    if (m.run?.state === "fail" && m.run.id) out.push({ label: "Show Failed Step…", icon: "graph", act: ask({ op: "failure", run: m.run }) });
    if (m.run) out.push(web(`Open Workflow Run (${m.run.name})`, m.run.url, !m.hub));
  } else if (m.kind === "branch") {
    const current = m.name === m.branch, tip = [[`refs/heads/${m.name}`, m.sha]];
    out.push({ section: m.name });
    if (m.checkedOut) out.push({ label: "Go to Open Checkout", icon: "open", act: ask({ op: "open-checkout", branch: m.name }) });
    if (!current) out.push({ label: "Switch to Branch", icon: "check", act: ask({ op: "switch", branch: m.name, expect: { refs: tip } }) });
    if (m.upstream && !m.gone) {
      if (current) out.push({ label: `Pull from ${m.upstream}`, icon: "down", act: ask({ op: "pull", expect: here }) });
      else if (m.behind > 0 && m.ahead === 0 && m.remote && m.remoteBranch) {
        out.push({ label: `Fast-forward to ${m.upstream}`, icon: "down", act: ask({ op: "forward", branch: m.name, remote: m.remote, remoteBranch: m.remoteBranch, expect: { refs: tip } }) });
      }
    }
    if (m.upstream && !m.gone && m.remote && m.remoteBranch) {
      out.push({ label: `Push to ${m.upstream}`, icon: "up", act: ask({ op: "push", branch: m.name, remote: m.remote, remoteBranch: m.remoteBranch, track: false, expect: { refs: tip } }) });
    } else if (!m.upstream && origin) {
      out.push({ label: `Push to ${origin} and Track`, icon: "up", act: ask({ op: "push", branch: m.name, remote: origin, track: true, expect: { refs: tip } }) });
    }
    out.push(inGraph(true), review("refs/heads/" + m.name));
    out.push(prompt("Rename Branch…", "edit", { op: "branch-rename", branch: m.name,
      expect: { ...here, refs: [...here.refs, ...tip] } }));
    if (!current) out.push(
      revision("merge", "Merge Branch", `Merge ${m.name} at ${short(m.sha)} into ${m.branch ?? "HEAD"}.`),
      revision("rebase", "Rebase Current Branch", `Replay the current commits onto ${m.name} at ${short(m.sha)}. This rewrites commit IDs.`));
    out.push({ label: "New Branch from Here…", icon: "branch", act: naming({ what: "branch", at: m.sha, go: current }) });
    out.push(copy("Copy Name", m.name));
    if (m.pr) out.push(web(`Open Pull Request #${m.pr.number}`, m.pr.url, true));
    if (m.pr?.failure?.id) out.push({ label: "Show Failed Step…", icon: "graph", act: ask({ op: "failure", run: m.pr.failure }) });
    if (!current) out.push({
      label: "Delete Branch…", icon: "trash", rule: true,
      act: confirm({
        title: `Delete the branch “${m.name}”?`,
        detail: "This deletes only the local branch. If Git finds unmerged commits, you’ll be asked again.",
        button: "Delete Branch",
        request: { ...at, op: "branch-delete", name: m.name, expect: { ...here, refs: [["HEAD", m.head ?? null], ...tip] } },
      }),
    });
  } else if (m.kind === "remote") {
    out.push({ section: m.name });
    out.push(m.local
      ? { label: `Switch to “${m.short}”`, icon: "check", act: ask({ op: "switch", branch: m.short }) }
      : { label: `Switch to It as “${m.short}”`, icon: "check", act: ask({ op: "track", name: m.name }) });
    out.push(inGraph(true), review("refs/remotes/" + m.name));
    out.push(revision("merge", "Merge Remote Branch", `Merge ${m.name} into ${m.branch ?? "HEAD"}.`),
      revision("rebase", "Rebase Current Branch", `Replay local commits onto ${m.name}. This rewrites commit IDs.`));
    out.push(copy("Copy Name", m.name));
    if (m.hub && m.remote === "origin") out.push(web("Open Branch on GitHub", `${m.hub}/tree/${m.short.split("/").map(encodeURIComponent).join("/")}`, true));
  } else if (m.kind === "tag") {
    out.push({ section: m.name });
    out.push(inGraph());
    out.push(copy("Copy Name", m.name));
    out.push({ label: "New Branch Here…", icon: "branch", act: naming({ what: "branch", at: m.sha, go: m.sha === m.head }) });
    if (origin) out.push({ label: `Push Tag to ${origin}`, icon: "up", act: ask({ op: "tag-push", name: m.name, remote: origin }) });
    if (m.hub && m.release) out.push(web("Open Release on GitHub", `${m.hub}/releases/tag/${encodeURIComponent(m.name)}`, true));
    out.push({
      label: "Delete Tag…", icon: "trash", rule: true,
      act: confirm({
        title: `Delete the tag “${m.name}”?`,
        detail: "It is deleted here only: a tag already pushed stays on the remote.",
        button: "Delete Tag",
        request: { ...at, op: "tag-delete", name: m.name, expect: { refs: [[`refs/tags/${m.name}^{commit}`, m.sha]] } },
      }),
    });
  } else if (m.kind === "stash") {
    const same = { refs: [[m.ref, m.sha]] };
    out.push({ section: m.subject || m.ref });
    out.push({ label: "Apply", icon: "down", act: ask({ op: "stash-apply", ref: m.ref, expect: same }) });
    out.push({ label: "Apply and Drop", icon: "down", act: ask({ op: "stash-pop", ref: m.ref, expect: same }) });
    out.push({
      label: "Drop Stash…", icon: "trash", rule: true,
      act: confirm({
        title: "Drop this stash?",
        detail: `“${m.subject || m.ref}” is deleted without being applied. This can't be undone from here.`,
        button: "Drop Stash",
        request: { ...at, op: "stash-drop", ref: m.ref, expect: same },
      }),
    });
  } else if (m.kind === "file") {
    const name = m.path.slice(m.path.lastIndexOf("/") + 1);
    out.push({ section: name });
    if (m.work && m.mark === "!") {
      out.push({ label: "Open Merge Editor", icon: "graph", act: ask({ op: "resolve", path: m.path }) });
      out.push(question("Stage Resolved File", "check", "Have you resolved this file manually? This stages the current file or its deletion.",
        { op: "resolved", path: m.path }));
    } else if (m.work) {
      out.push(m.staged
        ? { label: "Unstage", icon: "minus", act: ask({ op: "unstage", paths: [m.path], expect: here }) }
        : { label: "Stage", icon: "plus", act: ask({ op: "stage", paths: [m.path], expect: here }) });
    }
    if (m.mark !== "D") out.push({ label: "Open in Editor", icon: "edit", act: ask({ op: "edit", path: m.path }) });
    if (m.work && !m.on) out.push(agent);
    if (m.work && m.mark === "U" && m.path !== ".gitignore")
      out.push(question("Add to .gitignore", "plus", `Ignore only “${m.path}” in this repository. The file stays on disk.`, { op: "ignore", path: m.path }));
    // The commits that changed the file. One git doesn't have yet has none.
    if (m.mark !== "U" && !(m.work && m.mark === "A")) out.push({ label: "Open History", icon: "history", act: ask({ op: "history", path: m.path, tab: m.tab }) });
    if (m.work && !["U", "A", "D", "!"].includes(m.mark)) out.push({ label: "Git Blame", icon: "history",
      act: () => openOverlay({ mod: MOD, kind: "dialog", width: 0.8, height: 0.78, props: { blame: { ...at, path: m.path, tab: m.tab } } }) });
    out.push(copy("Copy Path", m.path));
    const discardFile = m.work && !m.staged && m.mark !== "!";
    if (discardFile) out.push({
      label: "Discard Changes…", icon: "discard", rule: true,
      act: confirm({
        title: m.mark === "U" ? `Remove “${name}”?` : `Discard the changes to “${name}”?`,
        detail: m.both
          ? "It also has staged changes: those go too, and the file is as the last commit has it. All of it is kept as a stash, to bring back from the Stashes list."
          : "They are kept as a stash, so they can be brought back from the Stashes list.",
        button: m.mark === "U" ? "Remove" : "Discard",
        request: { ...at, op: "discard", path: m.path, expect: here },
      }),
    });
    if (m.work && m.mark !== "!") out.push(discardAll(!discardFile));
  } else if (m.kind === "work") {
    out.push({ section: "Uncommitted changes" });
    if (m.unstaged) out.push({ label: "Stage All", icon: "plus", act: ask({ op: "stage", expect: here }) });
    if (m.staged) out.push({ label: "Unstage All", icon: "minus", act: ask({ op: "unstage", expect: here }) });
    out.push({ label: "Stash All", icon: "stash", rule: true, act: ask({ op: "stash", expect: here }) });
    if (m.staged || m.unstaged) out.push(discardAll(false));
  } else if (m.kind === "checkouts") {
    out.push({ section: `Open checkout of ${m.name}` });
    for (const place of m.places) out.push({
      label: `${place.index} · ${place.name}`, icon: "folder",
      act: ask({ op: "open-checkout", branch: m.name, space: place.space }),
    });
  } else if (m.kind === "repos") {
    const name = (dir) => dir.slice(dir.lastIndexOf("/") + 1);
    const row = (r, label) => ({ label, icon: r.root === m.root ? "check" : "folder", state: m.states?.[r.root], act: ask({ op: "repo", to: r.root }) });
    const outside = m.repos.filter((r) => r.kind === "around"), here = m.repos.filter((r) => r.kind === "here"), inside = m.repos.filter((r) => r.kind === "inside");
    if (outside.length) out.push({ section: "Around this one" }, ...outside.map((r) => row(r, name(r.root))));
    if (here.length) out.push({ section: "The pane's own", rule: out.length > 0 }, ...here.map((r) => row(r, name(r.root))));
    // Under the folder: by their path from it, which tells two of the same name apart.
    if (inside.length) out.push({ section: `Inside ${name(m.base ?? "")}`, rule: out.length > 0 }, ...inside.map((r) => row(r, r.root.startsWith(`${m.base}/`) ? r.root.slice(m.base.length + 1) : r.root)));
  } else if (m.kind === "writer") {
    out.push({ section: "Commit messages are written by" });
    for (const w of m.writers ?? []) out.push({ label: w.label, icon: w.id === m.writer ? "check" : "none", act: ask({ op: "writer", id: w.id }) });
  } else if (m.kind === "commit-actions") {
    out.push({ section: "Commit" });
    for (const [mode, label] of [["commit", "Commit Staged"], ["all", "Commit All…"], ["signoff", "Commit with Sign-off"], ["amend", "Amend Last Commit…"]]) {
      if (mode !== "amend" || m.head) out.push({ label, icon: "check", act: ask({ op: "commit-options", mode }) });
    }
    if (m.head) out.push(question("Undo Last Commit", "discard", "Move the branch back one commit. Your changes will remain staged.", { op: "undo" }));
    out.push({ label: "Choose Message Writer…", icon: "write", act: ask({ op: "choose-writer" }) });
  } else if (m.kind === "worktrees") {
    out.push({ section: "Worktrees" }, prompt("Create Worktree…", "plus", { op: "worktree-add" }));
    for (const item of m.trees ?? []) {
      const label = item.branch || item.path.split("/").pop();
      out.push({ label: "Open " + label, icon: "folder", tip: item.path, act: ask({ op: "worktree-open", folder: item.path }) });
      if (!item.main && !item.locked && item.path !== m.root)
        out.push({ label: "Remove " + label + "…", icon: "trash", tip: item.path,
          act: ask({ op: "worktree-check", folder: item.path, expect: here }) });
    }
  } else if (m.kind === "remotes") {
    out.push({ section: "Remotes" }, prompt("Add Remote…", "plus", { op: "remote-add" }));
    for (const remote of m.remotes ?? []) out.push({ section: remote },
      prompt("Rename " + remote + "…", "edit", { op: "remote-rename", remote }),
      question("Remove " + remote, "trash", "Remove this remote and its tracking references from this checkout.", { op: "remote-remove", remote }));
  } else if (m.kind === "repo") {
    out.push({ section: m.name ?? "Repository" });
    out.push({ label: "Open Diff", icon: "edit", act: ask({ op: "diff" }) },
      { label: "Open Git Graph", icon: "graph", act: ask({ op: "graph" }) },
      submenu("Commit…", "check", "commit-actions"), submenu("Staging and Discard…", "edit", "work"),
      prompt("Stash Changes…", "stash", { op: "stash" }));
    out.push({ label: "Fetch", icon: "fetch", rule: true, act: ask({ op: "fetch" }) });
    if (m.remotes?.length) out.push(
      { label: "Sync Changes…", icon: "fetch", act: ask({ op: "sync-request" }) },
      question("Pull with Rebase", "down", "Replay local commits on top of the upstream changes.", { op: "pull-rebase" }));
    out.push(submenu("Manage Remotes…", "remote", "remotes"), submenu("Worktrees…", "folder", "worktrees"));
    if (m.branch) out.push(review("refs/heads/" + m.branch));
    if (m.head) out.push({ label: "New Branch…", icon: "branch", act: naming({ what: "branch", at: m.head, go: true }) });
    if (m.head) out.push({ label: "New Tag…", icon: "tag", act: naming({ what: "tag", at: m.head }) });
    out.push({ label: m.github ? "Stop GitHub Checks" : "Show PRs and Checks via gh", icon: "remote", rule: true, act: ask({ op: "github" }) });
    if (m.hub) out.push(web("Open on GitHub", m.hub, true));
  }
  return out;
}

// Whether there is anything to offer: a menu of nothing isn't opened.
export const any = (m) => rows(m).some((r) => r.act);
// How tall the popup is, so it is no taller than its rows. A long list (of repositories)
// scrolls inside the most it may be.
const TALLEST = 520;
const tall = (list) => list.reduce((h, r) => h + (r.rule ? 9 : 0) + (r.section ? 24 : ROW), 12);
export const height = (m) => Math.min(TALLEST, tall(rows(m)));

export default class Menu {
  init(cx) {
    this.at = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const list = rows(p.menu ?? {});
    const choices = list.filter((r) => r.act);
    const choose = (r, cx) => {
      closeOverlay(p.overlay);
      r.act(cx);
    };
    // The popup is as tall as its rows, so nothing here may scroll by itself: a list too long
    // for it is given the height it may have, and scrolls in that.
    const long = tall(list) > TALLEST;
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .when(long, (el) => el.h(TALLEST).overflow_y_scroll())
      .when(!long, (el) => el.min_h(0))
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % choices.length;
        else if (e.key === "up") this.at = (this.at + choices.length - 1) % choices.length;
        else if (e.key === "enter") { if (choices[this.at]) choose(choices[this.at], cx); }
        else if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        cx.notify();
      })
      .children(list.map((r, i) =>
        v_flex()
          .flex_none()
          .when(Boolean(r.rule), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
          .child(r.section
            ? div().px(8).pt(3).pb(4).text_size(11).text_color(t.dim).truncate().child(r.section)
            : h_flex()
              .id(`mi-${i}`)
              .h(ROW)
              .px(8)
              .gap(9)
              .rounded(7)
              .items_center()
              .text_color(t.foreground)
              .when(choices[this.at] === r, (el) => el.bg(t.selected))
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => choose(r, cx))
              .child(ICON[r.icon] ? svg(ICON[r.icon]).size(14).flex_none().text_color(t.muted) : div().w(14).flex_none())
              .child(div().flex_1().min_w(0).truncate().when(Boolean(r.tip), (el) => el.tooltip(r.tip)).child(r.label))
              .when(Boolean(r.state), (el) => el.child(stands(t, r.state))))));
  }
}
