// One dialog owns one draft. It never goes through shared storage, the
// system clipboard or a shell command line.
import { div, image, svg } from "gpui-kit";
import { Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, hc, notify, settings, window } from "herdr";
import { agents, identities, liveRows, localTerminals, read } from "./reader.js";

const LIMIT = 12000;
const changed = "This agent changed or closed. Select it again.";
const uncertain = "Delivery unconfirmed. Check the terminal before resending.";

function environment() {
  const wsl = settings()?.wsl || null;
  return { wsl, windows: !wsl && window()?.platform === "windows" };
}

function draftError(text) {
  if (text.length > LIMIT) return "Use at most 12,000 characters.";
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(text))
    return "Remove control characters before sending.";
}

function matches(target, t) {
  return t && t.address === target.address && t.agent === target.agent &&
    t.pid === target.pid && t.created === target.created &&
    t.foreground?.pid === target.foreground;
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
      !ownsInput(term, target.agent) || (term.status?.app && program(term.status.app) !== target.agent))
    return changed;
  switch (term.status?.state) {
    case "idle": return null;
    case "working": return "Wait for the current reply to finish.";
    case "blocked": return "Resolve the prompt in the agent's terminal first.";
    case "done": return "Check the latest reply and wait for the agent to become idle.";
    default: return "This agent hasn't reported that it is ready.";
  }
}

async function verify(where, target) {
  const current = localTerminals();
  if (!/^t[0-9a-z]+$/i.test(target.address) || !Object.hasOwn(agents, target.agent) ||
      !target.pid || !target.created || !current.some(t => matches(target, t))) return changed;
  // The same CLI process can switch to another conversation in place.
  const result = await read(where, { op: "running", terminals: identities(current) });
  const owner = liveRows([target], current, result.running || {}, where.windows).get(target.key);
  if (owner?.address !== target.address) return changed;
  const info = await hc(["get", "--json", target.address]);
  return info.code ? changed : readiness(target, JSON.parse(info.stdout));
}

function recipient(t, target) {
  const provider = agents[target.agent];
  const icon = "icons/" + provider.icon + ".svg";
  return h_flex().items_center().gap(8).min_w(0).h(30)
    .child((target.agent === "pi" ? svg(icon).text_color(t.foreground) : image(icon)).size(16).flex_none())
    .child(div().font_semibold().flex_none().child(provider.label))
    .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(target.name))
    .child(div().text_size(11.5).text_color(t.dim).child(target.address));
}

export class AgentMessage {
  constructor({ overlay, agentMessage }) {
    this.overlay = overlay;
    this.where = environment();
    this.target = agentMessage.target;
    this.input = TextareaState.new({ rows: 6, placeholder: "Write a message…" });
    this.input.on("change", (_, cx) => { this.error = null; cx.notify(); });
    this.input.on("submit", (event, cx) => { if (event.secondary) this.send(cx); });
    this.input.focus();
  }

  close() {
    this.closed = true;
    this.input.release();
  }

  send(cx) {
    if (this.closed || this.busy || this.sent || checking()) return;
    const text = this.input.value().replace(/\r\n?/g, "\n");
    const target = this.target;
    if (!text.trim() || !target || draftError(text)) return;
    const sameHost = () => {
      const now = environment();
      return now.wsl === this.where.wsl && now.windows === this.where.windows;
    };
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const reason = sameHost() ? await verify(this.where, target) : changed;
        if (this.closed) return;
        if (reason || !sameHost() || !localTerminals().some(t => matches(target, t))) {
          this.error = reason || changed;
          return;
        }
        if (this.input.value().replace(/\r\n?/g, "\n") !== text) {
          this.error = "Draft changed. Send again when ready.";
          return;
        }
        // The core checks the status again at delivery. Never force a
        // prompt, retry a timeout, or send to whichever pane has focus.
        this.submitted = true;
        const reply = await hc(["send", "--json", "--if", "idle", "--", target.address, text]);
        if (this.closed) return;
        const receipt = JSON.parse(reply.stdout || reply.stderr);
        if (reply.code || !Number.isInteger(receipt.turn)) {
          this.error = ["blocked", "status_mismatch"].includes(receipt.error?.kind)
            ? "Agent is busy or needs attention. Nothing was sent." : uncertain;
          return;
        }
        this.sent = true;
        notify({ title: "Message sent to " + agents[target.agent].label + " · " + target.address,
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
    const text = this.input.value();
    const invalid = draftError(text);
    const error = invalid || this.error;
    const enabled = !this.busy && !!this.target && !!text.trim() && !invalid;
    return v_flex().id("agent-message").w_full().p(16).gap(10).text_size(13).text_color(t.foreground)
      .child(div().text_size(14).font_semibold().child("Send Message"))
      .child(recipient(t, this.target))
      .child(Textarea.new(this.input).disabled(!!this.busy).w_full().h(142).px(10).py(8).rounded(6)
        .bg(t.background).border_1().border_color(t.input))
      .when(!!error, el => el.child(div().text_size(12).text_color(t.blocked).child(error)))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(11.5).text_color(t.dim).child("Ctrl + Enter"))
        .when(!this.busy, el => el.child(h_flex().id("message-cancel").h(28).px(10).rounded(5)
          .items_center().cursor_pointer().hover(s => s.bg(t.hover))
          .on_click(() => closeOverlay(this.overlay)).child("Cancel")))
        .child(h_flex().id("message-send").h(28).px(14).rounded(5).items_center().font_semibold()
          .bg(enabled ? t.accent : t.raised).text_color(enabled ? t.background : t.dim)
          .when(enabled, el => el.cursor_pointer().on_click((_e, cx) => this.send(cx)))
          .child(this.busy ? "Sending…" : "Send")));
  }
}
