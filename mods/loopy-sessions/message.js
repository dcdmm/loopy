// One dialog owns one draft. It never goes through shared storage, the
// system clipboard or a shell command line.
import { div, image, svg } from "gpui-kit";
import { Scrollbar, Textarea, TextareaState, h_flex, v_flex, v_virtual_list } from "gpui-base";
import { checking, closeOverlay, hc, notify, settings } from "herdr";
import { agents, environment, identities, liveRows, localTerminals, projectAddresses, read } from "./reader.js";
import { collapseDraft, compose, receiveDraft } from "./draft.js";
import { SourceView } from "./source.js";
import { delegatePrompt, peerCommand } from "./delegate.js";
import { delegation, remember } from "./delegations.js";
import { sendToAgent, startRelay, supervisorPrompt } from "./relay.js";

const LIMIT = 12000;
const WRAP_LIMIT = 12, ATTACHMENT_ROW = 22, RECIPIENT_ROW = 32;
const changed = "This agent changed or closed. Select it again.";
const changedTurns = "The selected turns changed. Review the sessions before sending.";
const uncertain = "Delivery unconfirmed. Check the terminal before resending.";

function draftError(text, delegate) {
  if (delegate && text.length > 8000) return "Use at most 8,000 characters for a task.";
  if (text.length > LIMIT) return "Use at most 12,000 characters.";
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(text))
    return "Remove control characters before sending.";
}

// Never retarget a draft if a CLI resumes another conversation in place.
// Leave transient status and user-editable pane names out of the snapshot.
function signature(t) {
  return JSON.stringify([t.cwd, t.argv, t.foreground?.name, t.foreground?.argv]);
}

function matches(target, t) {
  return t && t.address === target.address && t.agent === target.agent &&
    t.pid === target.pid && t.created === target.created && t.title === target.title &&
    t.foreground?.pid === target.foreground && target.signature === signature(t);
}

export function eligible(t) {
  return Object.hasOwn(agents, t.agent) && t.pid && t.created &&
    /^t[0-9a-z]+$/i.test(t.address) && !["bash", "sh", "zsh", "fish", "pwsh", "powershell", "cmd"]
      .includes(program(t.foreground?.name));
}

function choices(terminals) {
  return terminals.filter(eligible).map(t => ({
    address: t.address, agent: t.agent, pid: t.pid, created: t.created, foreground: t.foreground?.pid,
    signature: signature(t), title: t.title, status: t.status,
    name: t.name || t.title || t.cwd?.split(/[\\/]/).filter(Boolean).pop() || "",
  }));
}

function program(value) {
  return String(value || "").split(/[\\/]/).pop().toLowerCase()
    .replace(/\.(exe|cmd|bat|[mc]?js)$/, "").replace(/^claude[ -]code$/, "claude")
    .replace(/^codex-cli$/, "codex").replace(/^pi-coding-agent$/, "pi")
    .replace(/^antigravity(?:-cli)?$/, "agy");
}

// On Windows in particular, the last agent report can survive a return
// to PowerShell. Require the current program, not just its last OSC title.
function ownsInput(term, agent) {
  const fg = term.foreground;
  const argv = fg ? fg.argv : term.argv;
  const owner = program(fg?.name || argv?.[0]);
  if (owner === agent) return true;
  if (!["node", "bun"].includes(owner)) return false;
  const script = argv?.[1] || "";
  return program(script) === agent ||
    (agent === "pi" && /[\\/]pi-coding-agent[\\/]dist[\\/]cli\.js$/i.test(script)) ||
    (agent === "claude" && /[\\/]claude-code[\\/]cli\.js$/i.test(script));
}

function readiness(target, term) {
  if (term?.state !== "live" || term.address !== target.address || term.pid !== target.pid ||
      term.created_ms !== target.created || (target.foreground && term.foreground?.pid !== target.foreground) ||
      (term.status?.app && program(term.status.app) !== target.agent))
    return changed;
  if (!ownsInput(term, target.agent)) return "Cannot verify the foreground agent. Use its terminal instead.";
  switch (term.status?.state) {
    case "idle":
    case "done": return null;
    case "working": return "Wait for the current reply to finish.";
    case "blocked": return "Resolve the prompt in the agent's terminal first.";
    default: return "This agent hasn't reported that it is ready.";
  }
}

async function verify(where, targets, snapshots, current = localTerminals()) {
  if (!sameHost(where)) return changed;
  if (targets.some(target => !current.some(t => eligible(t) && matches(target, t)))) return changed;
  // One lookup covers both linked conversations. New terminals need only
  // the live Herdr checks below. Never reuse a lookup across turns.
  const linked = targets.filter(t => t.id);
  if (linked.length) {
    const result = await read(where, { op: "running", terminals: identities(current) });
    const owners = liveRows(linked, current, result.running || {}, where.windows);
    if (linked.some(t => owners.get(t.key)?.address !== t.address)) return changed;
  }
  return checkTurns(targets, snapshots);
}

async function checkTurns(targets, snapshots) {
  for (const target of targets) {
    const info = await hc(["get", "--json", target.address]);
    if (info.code) return changed;
    const raw = JSON.parse(info.stdout);
    const reason = readiness(target, raw);
    if (reason) return reason;
    if (!Number.isSafeInteger(raw.turn) || raw.turn < 0) return changed;
    snapshots[target.address] = { turn: raw.turn, status: raw.status.state,
      relay: target.agent === "codex" && ![raw.foreground?.argv, raw.argv].some(argv => argv?.includes("--no-daemon")) };
  }
  return null;
}

function sameHost(where) {
  const now = environment();
  return now.wsl === where.wsl && now.windows === where.windows;
}

function recheck(where) {
  return async (target, turn, afterReply = false) => {
    const snapshots = {}, current = localTerminals();
    // Codex may name a thread on its first reply. Accept the new title only
    // for a linked session and pin it throughout the fresh ID and turn checks.
    if (afterReply && target.agent === "codex" && target.id) {
      const live = current.find(t => t.address === target.address);
      target = { ...target, title: live?.title };
    }
    if (await verify(where, [target], snapshots, current) || !sameHost(where) ||
        !localTerminals().some(t => matches(target, t)) || snapshots[target.address].turn !== turn) throw Error();
    return snapshots[target.address];
  };
}

// Only a definite rejection is safe to retry. An interrupted call may have
// reached the terminal even when no receipt came back.
async function deliver(address, body, info) {
  try {
    const receipt = await sendToAgent(address, body, info);
    if (!receipt)
      return { state: "failed", reason: "Agent is busy or needs attention. Nothing was sent." };
    if (receipt.started === false) return { state: "unknown", reason: uncertain };
    return { state: "sent" };
  } catch { return { state: "unknown", reason: uncertain }; }
}

// Only use a terminal number when the visible names would be ambiguous.
export function agentLabel(target, peers = []) {
  const provider = agents[target.agent].label;
  const title = t => {
    const name = (t.name || "").replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
    const text = name && name !== provider && !name.startsWith(provider + " ") ? provider + " " + name : name || provider;
    const chars = Array.from(text);
    return chars.length > 24 ? chars.slice(0, 23).join("") + "…" : text;
  };
  const label = title(target);
  const duplicate = peers.some(t => t.address !== target.address && t.agent === target.agent && title(t) === label);
  return duplicate ? label + " · " + target.address : label;
}

function recipient(t, target, result, label) {
  const provider = agents[target.agent];
  const icon = "icons/" + provider.icon + ".svg";
  const status = result ? { sent: "Sent", failed: "Not sent", unknown: "Unconfirmed" }[result.state]
    : { blocked: "Needs you", working: "Working", done: "New reply" }[target.status];
  const color = result ? (result.state === "sent" ? t.done : t.blocked) : t[target.status];
  const row = h_flex().items_center().gap(8).min_w(0).flex_1().h(30)
    .child((target.agent === "pi" ? svg(icon).text_color(t.foreground) : image(icon)).size(16).flex_none());
  if (label) return row.id("delegate-" + target.address).tooltip(target.address)
    .child(div().flex_1().min_w(0).truncate().font_semibold().child(label));
  return row
    .child(div().font_semibold().flex_none().child(provider.label))
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(target.name))
    .when(!!status, el => el.child(div().text_size(11.5).text_color(color ?? t.muted).child(status)))
    .child(div().text_size(11.5).text_color(t.dim).child(target.address));
}

export class AgentMessage {
  constructor({ overlay, agentMessage }, cx) {
    this.overlay = overlay;
    this.where = environment();
    const draft = receiveDraft(agentMessage, this.where);
    if (!draft) {
      this.closed = true;
      cx.timer.after(0, () => closeOverlay(overlay));
      return;
    }
    this.items = draft.items;
    this.links = draft.links ?? agentMessage.links;
    this.selected = new Map();
    this.results = draft.results ?? new Map();
    this.initiator = draft.initiator;
    this.target = draft.target;
    const { initiator } = agentMessage, terminals = localTerminals();
    if (initiator) {
      const current = terminals.find(t => t.address === initiator.address);
      this.initiator = { ...initiator, signature: current && signature(current), title: current?.title };
    }
    this.source = (agentMessage.source || "").replace(/[\x00-\x1f\x7f]/g, " ");
    this.options = this.peers(terminals);
    for (const target of draft.selected?.values() || []) {
      if (terminals.some(t => eligible(t) && matches(target, t))) this.selected.set(target.address, target);
      else this.error = changed;
    }
    if (this.target && !terminals.some(t => eligible(t) && matches(this.target, t))) {
      this.error = changed;
      this.target = null;
    }
    const placeholder = this.initiator ? "What should the worker do?" : "Write a message…";
    this.input = TextareaState.new({ rows: 5, placeholder, value: draft.text });
    this.input.on("change", (_, cx) => { this.preview = this.error = null; cx.notify(); });
    this.input.on("submit", (event, cx) => { if (event.secondary) this.send(cx); });
    this.input.focus();
  }

  close() {
    this.closed = true;
    this.original?.close();
    this.input?.release();
  }

  collapse() {
    if (this.closed || this.busy || this.sent || !sameHost(this.where)) return;
    const { where, items, links, initiator, target, selected, results } = this;
    collapseDraft({ where, items, links, initiator, target, selected, results, text: this.input.value() });
    this.closed = true;
    closeOverlay(this.overlay);
  }

  finish(title, level = "success") {
    this.sent = true;
    notify({ title, level, timeout: 2200 });
    closeOverlay(this.overlay);
  }

  draft() {
    return compose(this.input.value(), this.items);
  }

  expired() {
    return this.items.some(item => item.grant && item.grant.expires * 1000 <= Date.now())
      ? "Session reference expired. Remove it and add the session again." : null;
  }

  // Prepare once for all recipients, before their final live-terminal
  // checks. A preview (including a supervisor preview) never activates.
  async activate(text) {
    const grants = this.items.filter(item => item.grant).map(item => item.grant);
    try {
      if (!sameHost(this.where) || this.closed || this.draft() !== text) throw Error(changed);
      const reply = await read(this.where, { op: "activate", grants });
      if (!reply.ready || this.closed || !sameHost(this.where) || this.draft() !== text)
        throw Error("Draft or environment changed. Check the message and try again.");
      return true;
    } catch (err) {
      this.error = err.message || "Session unavailable. Add the session again or quote messages.";
      return false;
    }
  }

  peers(terminals = localTerminals()) {
    const here = projectAddresses();
    return choices(terminals).filter(t => t.address !== this.initiator?.address).map(t => {
      const link = this.links?.[t.address];
      return link?.agent === t.agent ? { ...t, ...link } : t;
    }).sort((a, b) => Number(here.has(b.address)) - Number(here.has(a.address)));
  }

  choose(target, cx) {
    if (this.busy || this.closed || this.sent) return;
    if (this.initiator) {
      this.preview = null;
      this.target = target;
      if (!target) this.options = this.peers();
    } else {
      const key = target.address;
      const previous = this.results.get(key);
      if (previous && previous.state !== "failed") return;
      this.results.delete(key);
      if (!this.selected.delete(key)) this.selected.set(key, target);
    }
    this.error = null;
    if (!this.preview) this.input.focus();
    cx.notify();
  }

  option(t, target) {
    const key = target.address;
    const result = this.results.get(key);
    const locked = this.busy || (result && result.state !== "failed");
    const selected = this.selected.has(key);
    return h_flex().id("message-to-" + key).flex_none().h(RECIPIENT_ROW).px(6).pr(12).gap(9)
      .items_center().rounded(5)
      .accessibility_label([agents[target.agent].label, target.name, key,
        result?.state || (selected ? "selected" : "")].join(" "))
      .when(selected, el => el.bg(t.raised))
      .when(!!result?.reason, el => el.tooltip(result.reason))
      .when(!locked, el => el.cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => this.choose(target, cx)))
      .when(!this.initiator, el => el.child(h_flex().size(15).flex_none().rounded(4).border_1()
        .border_color(selected ? t.accent : t.input).items_center().justify_center()
        .when(selected, box => box.bg(t.accent)
          .child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent_foreground)))))
      .child(recipient(t, target, result));
  }

  label(target) {
    return agentLabel(target, [this.initiator, ...this.options]);
  }

  recipients(t, visible) {
    if (this.target) return h_flex().items_center().gap(10)
      .child(recipient(t, this.target, null, this.label(this.target)))
      .when(!this.busy, el => el.child(div().id("message-change").cursor_pointer()
        .text_size(12).text_color(t.accent).on_click((_e, cx) => this.choose(null, cx)).child("Change")));
    const rows = this.options;
    if (!rows.length) return div().text_color(t.muted).child(this.initiator
      ? "Open another local agent to delegate a task." : "No local agents running in this environment.");
    return v_flex().gap(4).flex_none()
      .child(div().text_size(12).text_color(t.muted).child(this.initiator ? "Choose a worker" : "Recipients"))
      .child(v_flex().id("message-recipients").h(visible * RECIPIENT_ROW).overflow_y_scrollbar()
        .when(rows.length > visible, el => el.mode("always").pr(5))
        .children(rows.map(target => this.option(t, target))));
  }

  async sendSelection(target, text, turn) {
    try {
      const snapshots = {};
      let reason = await verify(this.where, [target], snapshots);
      if (this.closed) return;
      const info = snapshots[target.address];
      // Some agents stay done until their next prompt. Core offers --if
      // idle but no --if done. Recheck the exact completed turn immediately
      // before delivery and require a matching receipt, as for delegation.
      const completed = info?.status === "done";
      if (completed) {
        if (turn != null && turn !== info.turn) return { state: "failed", reason: changedTurns };
        const latest = {};
        reason = await checkTurns([target], latest);
        const current = latest[target.address];
        if (!reason && (current.status !== "done" || current.turn !== info.turn)) reason = changedTurns;
      }
      if (this.closed) return;
      if (reason || !sameHost(this.where) || !localTerminals().some(t => matches(target, t)))
        return { state: "failed", reason: reason || changed };
      const expired = this.expired();
      if (expired) return { state: "failed", reason: expired };
      if (this.draft() !== text)
        return { state: "failed", reason: "Draft changed. Send again when ready." };
      return deliver(target.address, text, completed ? info : undefined);
    } catch {
      return { state: "failed", reason: "Could not verify the agent. Nothing was sent." };
    }
  }

  sendSelected(cx, text) {
    const targets = [...this.selected.values()];
    if (!targets.length) return;
    const turns = new Map(localTerminals().map(t => [t.address, t.turn]));
    this.busy = true;
    this.error = null;
    for (const target of targets) this.results.delete(target.address);
    cx.notify();
    cx.spawn(async cx => {
      if (this.items.some(i => i.grant) && !await this.activate(text)) {
        this.busy = false;
        if (!this.closed) cx.notify();
        return;
      }
      // Share a frozen draft across a bounded number of independent sends.
      // Each worker rechecks the terminal immediately before its own send.
      const queue = targets.values();
      const worker = async () => {
        for (const target of queue) {
          if (this.closed) return;
          const result = await this.sendSelection(target, text, turns.get(target.address));
          if (this.closed) return;
          this.results.set(target.address, result);
          if (result.state !== "failed") this.selected.delete(target.address);
          cx.notify();
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
      if (this.closed) return;
      this.busy = false;
      const results = [...this.results.values()];
      const sent = results.filter(r => r.state === "sent").length;
      const unknown = results.filter(r => r.state === "unknown").length;
      if (sent === results.length) {
        const one = targets[0];
        return this.finish(sent === 1 ? "Message sent to " + agents[one.agent].label + " · " + one.address
          : "Sent to " + sent + " agents");
      }
      this.error = results.length === 1 ? results[0].reason : [sent + " sent",
        this.selected.size && this.selected.size + " not sent",
        unknown && unknown + " unconfirmed"].filter(Boolean).join(" · ");
      cx.notify();
    });
  }

  send(cx, previewOnly = false) {
    if (this.closed || this.original || this.busy || this.sent || checking()) return;
    if (this.expired()) return cx.notify();
    const text = this.draft();
    const target = this.target, from = this.initiator;
    if (!text.trim() || draftError(text, from)) return;
    if (!from) {
      if (!previewOnly) return this.sendSelected(cx, text);
      this.preview = { body: text };
      return cx.notify();
    }
    if (!target || target.address === from.address) return;
    this.busy = previewOnly ? "preview" : "send";
    this.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        if (!previewOnly && this.items.some(i => i.grant) && !await this.activate(text)) return;
        const snapshots = {}, participants = [target, from];
        const reason = await verify(this.where, participants, snapshots);
        if (this.closed) return;
        if (reason) {
          this.error = reason;
          return;
        }
        const caller = snapshots[from.address];
        let command;
        if (!caller.relay) {
          command = await peerCommand(this.where);
          if (this.closed) return;
          if (!command) {
            this.error = "Could not locate the collaboration tool in this environment.";
            return;
          }
          // Locating Python can take time. Recheck both turns with Core,
          // supervisor last, without starting another history reader.
          const latest = {};
          const stale = sameHost(this.where) ? await checkTurns(participants, latest) : changed;
          if (this.closed) return;
          if (stale || JSON.stringify(latest) !== JSON.stringify(snapshots)) {
            this.error = stale || changedTurns;
            return;
          }
        }
        const live = localTerminals();
        if (!sameHost(this.where) || participants.some(p => !live.some(t => matches(p, t)))) {
          this.error = changed;
          return;
        }
        if (this.expired()) return;
        if (this.draft() !== text) {
          this.error = "Draft changed. Send again when ready.";
          return;
        }
        // Notifications can appear outside Herdr. Use only manually assigned
        // names there, as a conversation title may contain part of a prompt.
        const names = [from, target].map(p => live.find(t => t.address === p.address));
        const [supervisor, worker] = names.map(p => agentLabel(p, names));
        const notice = "Delegating · " + supervisor + " → " + worker;
        const job = delegation(this.where, from, target, [supervisor, worker]);
        // Share only local agent types and terminal numbers. Never include
        // titles, folder names, command lines or other conversations.
        caller.roster = live.filter(t => t.address !== from.address && eligible(t)).slice(0, 24)
          .map(t => t.agent + " " + t.address).join(", ");
        // Preview the real first message. Recheck both agents at send time
        // and refuse to substitute a changed command, roster or turn.
        const plan = this.preview?.plan;
        if (plan) {
          job.token = plan.token;
          if (plan.requestToken) caller.requestToken = plan.requestToken;
        }
        const body = caller.relay ? supervisorPrompt(target, text, caller)
          : delegatePrompt(command, from, target, text, snapshots[target.address], caller.roster, job.token);
        const turns = JSON.stringify(snapshots);
        if (previewOnly) {
          this.preview = { body, plan: { turns, token: job.token, requestToken: caller.requestToken } };
          return;
        }
        if (plan && (turns !== plan.turns || this.preview.body !== body)) {
          this.preview = null;
          this.error = "Delegation changed. Preview the message again.";
          return;
        }
        if (caller.relay) {
          if (!startRelay(cx, this.where, from, target, text, snapshots, recheck(this.where), job)) {
            this.error = "One of these agents is already in a delegation.";
            return;
          }
          remember(job);
          return this.finish(notice, "info");
        }
        // Give the initiating agent the user's task. Its own tool call
        // contacts the peer and receives the answer in the same turn.
        this.submitted = true;
        const result = await deliver(from.address, body, caller);
        if (result.state === "sent") remember(job);
        if (this.closed) return;
        if (result.state === "unknown")
          return this.finish("Check " + supervisor + " before resending. Turn not confirmed.", "warning");
        if (result.state === "sent")
          return this.finish(notice, "info");
        this.error = result.reason;
      } catch {
        this.error = this.submitted ? uncertain : "Could not verify the agent. Nothing was sent.";
      } finally {
        if (!this.closed) {
          this.busy = this.submitted = false;
          cx.notify();
        }
      }
    });
  }

  remove(item, cx, edit = false) {
    if (this.busy || this.closed || (edit && item.grant)) return;
    this.items = this.items.filter(other => other !== item);
    this.preview = this.error = null;
    if (edit) this.input.set_value([this.input.value(), item.text ?? item.body].filter(Boolean).join("\n\n"));
    this.input.focus();
    cx.notify();
  }

  previewItem(item, cx) {
    if (!item || this.busy || this.closed) return;
    this.preview = this.preview?.item === item ? null : { item, body: item.body };
    cx.notify();
  }

  openSource(item, cx) {
    if (this.busy || this.closed || !item.origin || !sameHost(this.where)) return;
    const request = req => {
      if (!sameHost(this.where)) throw Error(changed);
      return read(this.where, req);
    };
    this.original = new SourceView(item.origin, request, () => { this.original = null; });
    this.original.open(cx);
  }

  chip(t, item, i) {
    return h_flex().flex_none().items_center().h(26).max_w(225)
      .rounded(5).border_1().border_color(this.preview?.item === item ? t.accent : t.input).bg(t.surface)
      .child(div().id("attachment-" + i).min_w(0).px(7).truncate().text_ellipsis_middle().child(item.name)
        .tooltip(item.body.split("\n", 1)[0]).when(!this.busy, el => el.cursor_pointer()
          .hover(s => s.text_color(t.accent)).on_click((_e, cx) => this.previewItem(item, cx))))
      .child(div().id("remove-attachment-" + i).flex_none().px(6).text_color(t.muted)
        .tooltip("Remove " + item.name).child("×").when(!this.busy, el => el.cursor_pointer()
          .hover(s => s.text_color(t.foreground)).on_click((_e, cx) => this.remove(item, cx))));
  }

  attachments(t, singleRow) {
    const items = this.items;
    if (items.length <= WRAP_LIMIT)
      return h_flex().id("message-attachments").w_full().flex_wrap().gap(5)
        .max_h(singleRow ? 26 : 60).overflow_y_scrollbar().pr(8)
        .children(items.map((item, i) => this.chip(t, item, i)));

    // Let GPUI supply the visible range, including after a scrollbar jump.
    // Virtual rows have one click target, so Remove lives in the preview.
    const id = "message-attachment-list";
    const list = v_virtual_list(id, items.length, ATTACHMENT_ROW, i => String(i), range =>
      items.slice(range.start, range.end).map((item, i) => {
        const source = item.body.split("\n", 1)[0];
        return h_flex().id("attachment-" + (range.start + i)).h(ATTACHMENT_ROW).w_full().items_center()
          .px(7).pr(14).rounded(4).gap(8).tooltip(source)
          .when(this.preview?.item === item, el => el.bg(t.raised).text_color(t.accent))
          .when(!this.busy, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
          .child(div().flex_1().min_w(0).truncate().text_ellipsis_middle().child(item.name))
          .child(div().max_w("60%").truncate().text_ellipsis_middle().text_size(12).text_color(t.muted).child(source));
      })).size_full().on_item_click((key, cx) => {
        if (this.items === items) this.previewItem(items[Number(key)], cx);
      });
    return div().relative().w_full().h(ATTACHMENT_ROW * (singleRow ? 1 : 3)).rounded(6).bg(t.surface)
      .child(list).child(Scrollbar.vertical(id).viewport_from_layout().mode("always").absolute().inset_0());
  }

  composer(t, text, invalid, { editor, singleRow }) {
    const preview = this.preview;
    const action = (id, label, fn) => div().id(id).flex_none().text_color(t.accent).child(label)
      .when(!this.busy, el => el.cursor_pointer().on_click((_e, cx) => fn(cx)));
    return v_flex().flex_none().gap(7)
      .when(this.items.length > 0, el => el.child(this.attachments(t, singleRow)))
      .child(preview
        ? div().w_full().h(editor).bg(t.background).rounded(6).border_1().border_color(t.input)
          .child(div().id("message-preview-" + this.items.indexOf(preview.item)).size_full().overflow_y_scrollbar()
            .child(div().w_full().p(10).pr(16).whitespace_normal().child(preview.body)))
        : Textarea.new(this.input).disabled(!!this.busy).w_full().h(editor).px(10).py(8).rounded(6)
          .bg(t.background).border_1().border_color(t.input))
      .child(h_flex().items_center().gap(10).text_size(12)
        .when(!!preview, el => el.child(action("message-edit", "Back", cx => {
          this.preview = null;
          this.input.focus();
          cx.notify();
        })))
        .when(!!preview?.item?.origin, el => el.child(action("attachment-source", "Open source",
          cx => this.openSource(preview.item, cx))))
        .when(!!preview?.item && !preview.item.grant, el => el.child(action("attachment-edit", "Move to text",
          cx => this.remove(preview.item, cx, true))))
        .when(!!preview?.item && this.items.length > WRAP_LIMIT, el => el.child(action("attachment-remove", "Remove",
          cx => this.remove(preview.item, cx))))
        .when(!!preview?.plan, el => el.child(div().text_color(t.muted).child("Message to supervisor")))
        .when((!preview || (!!preview.item && !preview.item.origin)) && !!text.trim() && !invalid && (!this.initiator || !!this.target),
          el => el.child(action("message-preview", "Preview message", cx => this.send(cx, true))))
        .child(div().flex_1())
        .child(div().text_color(invalid ? t.blocked : t.muted)
          .child(text.length + (this.initiator ? " / 8000" : " / 12000"))));
  }

  layout(error) {
    // Allow for Herdr's modal margins, then the header, actions and footer.
    // Keep complete recipient rows and an equally sized preview and editor.
    const height = Math.max(120, Math.floor(globalThis.window.viewport_size().height / (settings().zoom || 1)) - 84);
    const compact = height < 420, singleRow = height < 370 || this.items.length === 1;
    let room = height - (compact ? 140 : 164);
    if (this.items.length) room -= singleRow ? 34 : 73;
    if (this.initiator) room -= 40;
    if (error) room -= 32;
    const visible = Math.max(1, Math.min(this.target ? 1 : this.options.length, 5,
      Math.floor((room - (compact ? 68 : 92)) / RECIPIENT_ROW)));
    const editor = Math.max(68, Math.min(144, room - visible * RECIPIENT_ROW));
    return { height, compact, singleRow, visible, editor };
  }

  render(t) {
    if (this.closed) return div();
    if (this.original) return this.original.render(t).h(Math.min(520, this.layout().height)).p(14);
    const text = this.draft();
    const from = this.initiator;
    const invalid = draftError(text, from) || this.expired();
    const error = invalid || this.error;
    const count = this.selected.size;
    const enabled = !this.busy && (from ? !!this.target : count > 0) && !!text.trim() && !invalid;
    const retry = count && [...this.selected.keys()].every(key => this.results.get(key)?.state === "failed");
    const label = from ? "Delegate" : retry ? (count > 1 ? "Retry " + count : "Retry")
      : count > 1 ? "Send to " + count : "Send";
    const layout = this.layout(error), { height, compact } = layout;
    return v_flex().id("agent-message").w_full().max_h(height).overflow_y_scrollbar()
      .p(compact ? 10 : 16).gap(compact ? 6 : 10).text_size(13).text_color(t.foreground)
      .child(h_flex().flex_none().items_center().gap(10)
        .child(div().text_size(14).font_semibold().flex_none().child(from ? "Delegate Task" : "Add to Agent"))
        .when(this.items.length > (layout.singleRow ? 1 : 4), el => el.child(div().flex_none().text_size(12).text_color(t.muted)
          .child(this.items.length + " attachments")))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(this.source))
        .when(!this.busy, el => el.child(div().id("message-collapse").text_color(t.accent).cursor_pointer()
          .tooltip("Keep this draft and add more from other panels").on_click(() => this.collapse()).child("Collapse"))))
      .child(this.composer(t, text, invalid, layout))
      .when(!!from, el => el.child(h_flex().flex_none().gap(10).items_center()
        .child(div().w(78).flex_none().text_size(12).text_color(t.muted).child("Supervisor"))
        .child(recipient(t, from, null, this.label(from)))))
      .child(from && this.target ? h_flex().items_center().gap(10)
        .child(div().w(78).flex_none().text_size(12).text_color(t.muted).child("Worker"))
        .child(this.recipients(t).flex_1().min_w(0)) : this.recipients(t, layout.visible))
      .when(!!error, el => el.child(div().flex_none().text_size(12).text_color(t.blocked).child(error)))
      .child(h_flex().flex_none().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(from ? t.muted : t.dim)
          .child(from ? "Summary in " + this.label(from) : "Ctrl + Enter"))
        .when(!this.busy, el => el.child(h_flex().id("message-cancel").h(28).px(10).rounded(5)
          .items_center().cursor_pointer().hover(s => s.bg(t.hover))
          .on_click(() => closeOverlay(this.overlay)).child(this.results.size ? "Close" : "Cancel")))
        .child(h_flex().id("message-send").h(28).px(14).rounded(5).items_center().font_semibold()
          .bg(enabled ? t.accent : t.raised).text_color(enabled ? t.background : t.dim)
          .when(enabled, el => el.cursor_pointer().on_click((_e, cx) => this.send(cx)))
          .child(this.busy === "preview" ? "Preparing preview…" : this.busy ? "Sending…" : label)));
  }
}
