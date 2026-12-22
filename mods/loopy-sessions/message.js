// One dialog owns one draft. It never goes through shared storage, the
// system clipboard or a shell command line.
import { div, image, svg } from "gpui-kit";
import { Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, hc, notify, settings, window } from "herdr";
import { agents, identities, liveRows, localTerminals, read } from "./reader.js";
import { delegatePrompt, peerCommand } from "./delegate.js";
import { startRelay } from "./relay.js";

const LIMIT = 12000;
const changed = "This agent changed or closed. Select it again.";
const uncertain = "Delivery unconfirmed. Check the terminal before resending.";

function environment() {
  const wsl = settings()?.wsl || null;
  return { wsl, windows: !wsl && window()?.platform === "windows" };
}

function draftError(text, delegate) {
  if (delegate && text.length > 8000) return "Use at most 8,000 characters for a task.";
  if (text.length > LIMIT) return "Use at most 12,000 characters.";
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(text))
    return "Remove control characters before sending.";
}

// Never retarget a draft if a CLI resumes another conversation in place.
// Leave transient status and user-editable pane names out of the snapshot.
function signature(t) {
  return JSON.stringify([t.cwd, t.title, t.argv, t.foreground?.name, t.foreground?.argv]);
}

function matches(target, t) {
  return t && t.address === target.address && t.agent === target.agent &&
    t.pid === target.pid && t.created === target.created &&
    t.foreground?.pid === target.foreground && target.signature === signature(t);
}

export function choices(terminals = localTerminals()) {
  return terminals.filter(t => Object.hasOwn(agents, t.agent) && t.pid && t.created &&
    /^t[0-9a-z]+$/i.test(t.address) && !["bash", "sh", "zsh", "fish", "pwsh", "powershell", "cmd"]
      .includes(program(t.foreground?.name))).map(t => ({
    address: t.address, agent: t.agent, pid: t.pid, created: t.created, foreground: t.foreground?.pid,
    signature: signature(t), status: t.status,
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

function readiness(target, term, done) {
  if (term?.state !== "live" || term.address !== target.address || term.pid !== target.pid ||
      term.created_ms !== target.created || (target.foreground && term.foreground?.pid !== target.foreground) ||
      (term.status?.app && program(term.status.app) !== target.agent))
    return changed;
  if (!ownsInput(term, target.agent)) return "Cannot verify the foreground agent. Use its terminal instead.";
  switch (term.status?.state) {
    case "idle": return null;
    case "working": return "Wait for the current reply to finish.";
    case "blocked": return "Resolve the prompt in the agent's terminal first.";
    case "done":
      if (done && Number.isSafeInteger(term.turn) && term.turn >= 0) {
        done[target.address] = term.turn;
        return null;
      }
      return "Check the latest reply and wait for the agent to become idle.";
    default: return "This agent hasn't reported that it is ready.";
  }
}

async function verify(where, target, done, snapshots) {
  const current = localTerminals();
  if (!/^t[0-9a-z]+$/i.test(target.address) || !Object.hasOwn(agents, target.agent) ||
      !target.pid || !target.created || !current.some(t => matches(target, t))) return changed;
  // A Sessions row refers to a specific conversation. A terminal chosen
  // explicitly in Add to Agent can be new and have no history yet.
  if (target.id) {
    const result = await read(where, { op: "running", terminals: identities(current) });
    const owner = liveRows([target], current, result.running || {}, where.windows).get(target.key);
    if (owner?.address !== target.address) return changed;
  }
  const info = await hc(["get", "--json", target.address]);
  if (info.code) return changed;
  const raw = JSON.parse(info.stdout);
  const reason = readiness(target, raw, done);
  if (!reason && snapshots) {
    if (!Number.isSafeInteger(raw.turn) || raw.turn < 0) return changed;
    snapshots[target.address] = { turn: raw.turn, status: raw.status.state,
      relay: target.agent === "codex" && ![raw.foreground?.argv, raw.argv].some(argv => argv?.includes("--no-daemon")) };
  }
  return reason;
}

function sameHost(where) {
  const now = environment();
  return now.wsl === where.wsl && now.windows === where.windows;
}

function recheck(where) {
  return async (target, turn) => {
    const snapshots = {};
    if (!sameHost(where) || await verify(where, target, {}, snapshots) || !sameHost(where) ||
        !localTerminals().some(t => matches(target, t)) || snapshots[target.address].turn !== turn) throw Error();
    return snapshots[target.address];
  };
}

// Only a definite rejection is safe to retry. An interrupted call may have
// reached the terminal even when no receipt came back.
async function deliver(address, body, idle = true) {
  try {
    const guard = idle ? ["--if", "idle"] : [];
    const reply = await hc(["send", "--json", ...guard, "--", address, body]);
    const receipt = JSON.parse(reply.stdout || reply.stderr);
    if (["blocked", "status_mismatch"].includes(receipt.error?.kind))
      return { state: "failed", reason: "Agent is busy or needs attention. Nothing was sent." };
    if (!reply.code && !receipt.error && Number.isInteger(receipt.turn)) {
      if (receipt.started === false) return { state: "unknown", reason: uncertain, started: false };
      return { state: "sent" };
    }
  } catch { /* Never display raw errors, which can contain the draft. */ }
  return { state: "unknown", reason: uncertain };
}

function recipient(t, target, result) {
  const provider = agents[target.agent];
  const icon = "icons/" + provider.icon + ".svg";
  const status = result ? { sent: "Sent", failed: "Not sent", unknown: "Unconfirmed" }[result.state]
    : { blocked: "Needs you", working: "Working", done: "New reply" }[target.status];
  const color = result ? (result.state === "sent" ? t.done : t.blocked) : t[target.status];
  return h_flex().items_center().gap(8).min_w(0).flex_1().h(30)
    .child((target.agent === "pi" ? svg(icon).text_color(t.foreground) : image(icon)).size(16).flex_none())
    .child(div().font_semibold().flex_none().child(provider.label))
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(target.name))
    .when(!!status, el => el.child(div().text_size(11.5).text_color(color ?? t.muted).child(status)))
    .child(div().text_size(11.5).text_color(t.dim).child(target.address));
}

export class AgentMessage {
  constructor({ overlay, agentMessage }) {
    this.overlay = overlay;
    this.where = environment();
    this.links = agentMessage.links;
    this.selected = new Map();
    this.results = new Map();
    const { initiator } = agentMessage;
    if (initiator) {
      const current = localTerminals().find(t => t.address === initiator.address);
      this.initiator = { ...initiator, signature: current && signature(current) };
    }
    this.source = (agentMessage.source || "").replace(/[\x00-\x1f\x7f]/g, " ");
    this.options = this.peers();
    const placeholder = this.initiator ? "What should they work on together?" : "Write a message…";
    this.input = TextareaState.new({ rows: 6, placeholder, value: agentMessage.text || "" });
    this.input.on("change", (_, cx) => { this.error = this.confirm = null; cx.notify(); });
    this.input.on("submit", (event, cx) => { if (event.secondary && !this.confirm) this.send(cx); });
    this.input.focus();
  }

  close() {
    this.closed = true;
    this.input.release();
  }

  draft() {
    return this.input.value().replace(/\r\n?/g, "\n");
  }

  peers() {
    return choices().filter(t => t.address !== this.initiator?.address).map(t => {
      const link = this.links?.[t.address];
      return link?.agent === t.agent ? { ...t, ...link } : t;
    });
  }

  choose(target, cx) {
    if (this.busy || this.closed || this.sent) return;
    if (this.initiator) {
      this.target = target;
      if (!target) this.options = this.peers();
    } else {
      const key = target.address;
      const previous = this.results.get(key);
      if (previous && previous.state !== "failed") return;
      this.results.delete(key);
      if (!this.selected.delete(key)) this.selected.set(key, target);
    }
    this.error = this.confirm = null;
    this.input.focus();
    cx.notify();
  }

  option(t, target) {
    const key = target.address;
    const result = this.results.get(key);
    const locked = this.busy || (result && result.state !== "failed");
    const selected = this.selected.has(key);
    return h_flex().id("message-to-" + key).flex_none().h(32).px(6).pr(12).gap(9)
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

  recipients(t) {
    if (this.target) return h_flex().items_center().gap(10)
      .child(recipient(t, this.target))
      .when(!this.busy, el => el.child(div().id("message-change").cursor_pointer()
        .text_size(12).text_color(t.accent).on_click((_e, cx) => this.choose(null, cx)).child("Change")));
    const rows = this.options;
    if (!rows.length) return div().text_color(t.muted).child(this.initiator
      ? "Open another local agent to delegate a task." : "No local agents running in this environment.");
    return v_flex().gap(4)
      .child(div().text_size(12).text_color(t.muted).child(this.initiator ? "Delegate to" : "Recipients"))
      .child(v_flex().id("message-recipients").h(Math.min(rows.length, 5) * 32).overflow_y_scrollbar()
        .children(rows.map(target => this.option(t, target))));
  }

  async sendSelection(target, text) {
    try {
      if (!sameHost(this.where)) return { state: "failed", reason: changed };
      const reason = await verify(this.where, target);
      if (this.closed) return;
      if (reason || !sameHost(this.where) || !localTerminals().some(t => matches(target, t)))
        return { state: "failed", reason: reason || changed };
      if (this.draft() !== text)
        return { state: "failed", reason: "Draft changed. Send again when ready." };
      return deliver(target.address, text);
    } catch {
      return { state: "failed", reason: "Could not verify the agent. Nothing was sent." };
    }
  }

  sendSelected(cx, text) {
    const targets = [...this.selected.values()];
    if (!targets.length) return;
    this.busy = true;
    this.error = null;
    for (const target of targets) this.results.delete(target.address);
    cx.notify();
    cx.spawn(async cx => {
      // Share a frozen draft across a bounded number of independent sends.
      // Each worker rechecks the terminal immediately before its own send.
      const queue = targets.values();
      const worker = async () => {
        for (const target of queue) {
          if (this.closed) return;
          const result = await this.sendSelection(target, text);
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
        this.sent = true;
        const one = targets[0];
        const title = sent === 1 ? "Message sent to " + agents[one.agent].label + " · " + one.address
          : "Sent to " + sent + " agents";
        notify({ title, level: "success", timeout: 2200 });
        closeOverlay(this.overlay);
        return;
      }
      this.error = results.length === 1 ? results[0].reason : [sent + " sent",
        this.selected.size && this.selected.size + " not sent",
        unknown && unknown + " unconfirmed"].filter(Boolean).join(" · ");
      cx.notify();
    });
  }

  send(cx, confirmation = null) {
    if (this.closed || this.busy || this.sent || checking()) return;
    const text = this.draft();
    const target = this.target, from = this.initiator;
    if (!text.trim() || draftError(text, from)) return;
    if (!from) return this.sendSelected(cx, text);
    if (!target || target.address === from.address) return;
    if (this.confirm && this.confirm !== confirmation) return;
    this.busy = true;
    this.error = this.confirm = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const done = {}, snapshots = {};
        const reason = !sameHost(this.where) ? changed : (await verify(this.where, target, done, snapshots)) ||
          await verify(this.where, from, done, snapshots);
        if (this.closed) return;
        const relay = !reason && snapshots[from.address].relay;
        const command = !reason && !relay && await peerCommand(this.where);
        if (this.closed) return;
        const live = localTerminals();
        if (reason || !sameHost(this.where) || !live.some(t => matches(target, t)) || !live.some(t => matches(from, t))) {
          this.error = reason || changed;
          return;
        }
        if (!relay && !command) {
          this.error = "Could not locate the collaboration tool in this environment.";
          return;
        }
        if (this.draft() !== text) {
          this.error = "Draft changed. Send again when ready.";
          return;
        }
        if (Object.keys(done).length && confirmation !== JSON.stringify(snapshots)) {
          this.confirm = JSON.stringify(snapshots);
          this.error = "Completed reply in " + Object.keys(done).join(", ") + ". Start a new turn?";
          return;
        }
        // Share only local agent types and terminal numbers. Never include
        // titles, folder names, command lines or other conversations.
        snapshots[from.address].roster = choices(live)
          .filter(t => t.address !== from.address).slice(0, 24)
          .map(t => t.agent + " " + t.address).join(", ");
        if (relay) {
          if (!startRelay(cx, this.where, from, target, text, snapshots, recheck(this.where))) {
            this.error = "One of these agents is already in a delegation.";
            return;
          }
          this.sent = true;
          notify({ title: "Delegating · " + from.address + " → " + target.address, level: "info", timeout: 2200 });
          closeOverlay(this.overlay);
          return;
        }
        // Give the initiating agent the user's task. Its own tool call
        // contacts the peer and receives the answer in the same turn.
        const body = delegatePrompt(command, from, target, text, done,
          snapshots[target.address].turn, snapshots[from.address].roster);
        this.submitted = true;
        const result = await deliver(from.address, body, done[from.address] == null);
        if (this.closed) return;
        if (result.started === false) {
          this.sent = true;
          notify({ title: "Check " + from.address + " before resending. Turn not confirmed.", level: "warning" });
          closeOverlay(this.overlay);
          return;
        }
        if (result.state !== "sent") {
          this.error = result.reason;
          return;
        }
        this.sent = true;
        notify({ title: "Task sent to " + agents[from.agent].label + " · " + from.address,
          level: "success", timeout: 2200 });
        closeOverlay(this.overlay);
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

  render(t) {
    const text = this.draft();
    const from = this.initiator;
    const confirmation = this.confirm;
    const invalid = draftError(text, from);
    const error = invalid || this.error;
    const count = this.selected.size;
    const enabled = !this.busy && (from ? !!this.target : count > 0) && !!text.trim() && !invalid;
    const retry = count && [...this.selected.keys()].every(key => this.results.get(key)?.state === "failed");
    const label = from ? "Delegate" : retry ? (count > 1 ? "Retry " + count : "Retry")
      : count > 1 ? "Send to " + count : "Send";
    return v_flex().id("agent-message").w_full().p(16).gap(10).text_size(13).text_color(t.foreground)
      .child(h_flex().items_center().gap(12).justify_between()
        .child(div().text_size(14).font_semibold().flex_none().child(from ? "Delegate Task" : "Add to Agent"))
        .when(!!this.source, el => el.child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child(this.source))))
      .when(!!from, el => el.child(h_flex().gap(10).items_center()
        .child(div().w(38).text_size(12).text_color(t.muted).child("From")).child(recipient(t, from))))
      .child(from && this.target ? h_flex().items_center().gap(10)
        .child(div().w(38).text_size(12).text_color(t.muted).child("To"))
        .child(this.recipients(t).flex_1().min_w(0)) : this.recipients(t))
      .child(Textarea.new(this.input).disabled(!!this.busy).w_full().h(142).px(10).py(8).rounded(6)
        .bg(t.background).border_1().border_color(t.input))
      .when(!!error, el => el.child(div().text_size(12).text_color(t.blocked).child(error)))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(11.5).text_color(t.dim)
          .child(from ? "Result returns to " + agents[from.agent].label + " · " + from.address : "Ctrl + Enter"))
        .when(!this.busy, el => el.child(h_flex().id("message-cancel").h(28).px(10).rounded(5)
          .items_center().cursor_pointer().hover(s => s.bg(t.hover))
          .on_click(() => closeOverlay(this.overlay)).child(this.results.size ? "Close" : "Cancel")))
        .child(h_flex().id("message-send").h(28).px(14).rounded(5).items_center().font_semibold()
          .bg(enabled ? t.accent : t.raised).text_color(enabled ? t.background : t.dim)
          .when(enabled, el => el.cursor_pointer().on_click((_e, cx) => this.send(cx, confirmation)))
          .child(this.busy ? "Sending…" : confirmation ? "Continue" : label)));
  }
}
