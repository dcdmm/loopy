// One small, in-memory index across the sidebar and its dialogs. Never persist
// the task, a terminal transcript or a reply in Herdr settings or overlay props.
import { randomUUID } from "crypto";
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, openOverlay, window } from "herdr";
import { environment, localTerminals, location, read } from "./reader.js";

const jobs = Symbol.for("loopy-sessions.delegations");
const host = where => where.wsl ? "wsl:" + where.wsl : where.windows ? "windows" : "local";
const glyph = (name, size = 13) => svg("mods/workspace-chrome/" + name + ".svg").size(size).flex_none();

export function delegation(where, from, to, labels) {
  const side = ({ address, agent, id, pid, created, foreground }, label) =>
    ({ address, agent, id, pid, created, foreground, label });
  return { host: host(where), since: Date.now(), token: randomUUID().replaceAll("-", ""),
    supervisor: side(from, labels[0]), worker: side(to, labels[1]), route: labels.join(" → "), stage: "sent" };
}

export function remember(job) {
  const recent = globalThis[jobs] ??= [];
  recent.unshift(job);
  if (recent.length > 8) recent.pop();
}

function statusOf(job, terminals) {
  const state = p => terminals.find(t => t.address === p.address && t.created === p.created &&
    t.pid === p.pid && t.agent === p.agent && (!p.foreground || t.foreground?.pid === p.foreground))?.status;
  const supervisor = state(job.supervisor), worker = state(job.worker);
  if (job.stage === "unconfirmed") return "Check both terminals";
  if (supervisor === "blocked") return "Supervisor needs you";
  if (worker === "blocked") return "Worker needs you";
  if (worker === "working") {
    job.sawWorker = true;
    return "Worker running";
  }
  if (supervisor === "working") return job.sawWorker || job.stage === "reviewing" ? "Reviewing reply" : "Preparing task";
  return null;
}

function control(id, label, hint, action, t) {
  return h_flex().id(id).flex_none().h(22).px(4).rounded(4).items_center().justify_center()
    .text_size(12).cursor_pointer().tooltip(hint).accessibility_label(hint)
    .hover(s => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => { action(cx); cx.notify(); }).child(label);
}

export class Delegations {
  constructor(dialog) {
    this.overlay = dialog?.overlay;
    this.selected = dialog?.delegation;
  }

  clear() {
    this.pending?.cancel();
    if (this.viewing && this.viewing.viewer === this.overlay) delete this.viewing.viewer;
    this.viewing = null;
    this.pending = this.reading = this.key = this.replies = this.status = this.error = null;
  }

  // Herdr re-renders on terminal state changes. Only check the actual marked
  // turns on settling, opening the comparison, or an explicit refresh.
  update(cx, where, job, phase) {
    const stage = job.stage, key = [job.token, stage, phase].join("/");
    if (this.key === key || !window()?.visible || (!this.overlay && job.viewer)) return;
    this.clear();
    this.key = key;
    if (!this.overlay && (phase || job.ready)) return;
    // An open comparison already checks both replies. Pause the sidebar
    // for this job without sharing either reply with it.
    if (this.overlay) {
      this.viewing = job;
      job.viewer = this.overlay;
    }
    const ticket = this.reading = {};
    const current = () => {
      if (job.stage !== stage || (!this.overlay && job.viewer)) return false;
      const now = this.overlay ? environment() : location();
      return this.reading === ticket && window()?.visible && now && !now.remote &&
        host(now) === job.host && globalThis[jobs]?.includes(job);
    };
    this.pending = cx.timer.after(this.overlay ? 1 : 380, cx => {
      this.pending = null;
      cx.spawn(async cx => {
        try {
          if (!current()) return;
          const ref = ({ agent, id }) => ({ agent, id });
          const req = { op: "delegation-replies", since: job.since, token: job.token, statusOnly: !this.overlay,
            worker: ref(job.worker), supervisor: ref(job.supervisor) };
          // The native idle event can precede the final transcript write.
          // Back off for a few seconds, then leave manual refresh available.
          for (const delay of [0, 1200, 2400, 4800]) {
            if (delay) await cx.sleep(delay);
            if (!current() || (!this.overlay && job.ready)) return;
            const result = await read(where, req);
            if (!current()) return;
            const previous = this.status;
            if (this.overlay) this.replies = result;
            if (!phase) {
              const answered = side => side?.answered || !!side?.text;
              if (answered(result.worker) && answered(result.supervisor)) job.ready = true;
              else this.status = answered(result.worker) ? "Worker replied" : answered(result.supervisor)
                ? "No worker reply found" : "No reply found yet";
            }
            if (phase || job.ready) break;
            if (this.status !== previous) cx.notify();
          }
        } catch {
          if (current()) this.error = "Could not read the local replies.";
        } finally {
          if (this.reading === ticket) {
            if (!current()) this.clear();
            this.reading = null;
            cx.notify();
          }
        }
      });
    });
  }

  card(t, cx, where, terminals) {
    const items = globalThis[jobs]?.filter(j => j.host === host(where));
    if (!items?.length) return;
    if (this.newest !== items[0]) { this.selected = null; this.newest = items[0]; }
    const index = Math.max(0, items.findIndex(j => j.token === this.selected));
    const job = items[index];
    const phase = job.ready ? null : statusOf(job, terminals);
    this.update(cx, where, job, phase);
    const status = job.ready ? "Replies ready" : phase || this.status || (this.error ? "Replies unavailable" : "Checking replies…");
    const step = (offset, direction, hint) => control("delegate-" + direction, glyph("chevron-" + direction), hint,
      () => { this.selected = items[(index + offset + items.length) % items.length].token; }, t);
    return v_flex().mx(9).my(4).px(8).py(5).gap(1).flex_none().rounded(6).bg(t.raised).text_color(t.muted)
      .child(h_flex().items_center().gap(2)
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground)
          .tooltip(job.route).child(job.route))
        .when(items.length > 1, el => el.child(step(1, "left", "Older delegation"))
          .child(div().text_size(11).child((items.length - index) + "/" + items.length))
          .child(step(-1, "right", "Newer delegation")))
        .child(control("delegate-dismiss", glyph("x"), "Dismiss without stopping the agents", () => {
          globalThis[jobs] = globalThis[jobs].filter(item => item !== job);
          this.clear();
        }, t)))
      .child(h_flex().items_center().gap(5).text_size(11.5)
        .child(glyph(job.ready ? "circle-check" : "branch").text_color(job.ready ? t.done : t.muted))
        .child(div().flex_1().min_w(0).truncate().child(status))
        .child(control("delegate-view", job.ready ? "Compare" : "View", "View both replies", () => {
          openOverlay({ mod: "loopy-sessions", kind: "dialog", modal: true, width: 780, props: { delegation: job.token } });
        }, t).text_color(t.accent)));
  }

  dialog(t, cx) {
    const where = environment();
    const job = globalThis[jobs]?.find(j => j.host === host(where) && j.token === this.selected);
    const phase = job && !job.ready ? statusOf(job, localTerminals()) : null;
    if (job) this.update(cx, where, job, phase);
    else this.clear();
    const column = (key, label) => {
      const reply = this.replies?.[key];
      const text = reply?.text || (reply?.found ? "Waiting for a reply…" : this.reading ? "Reading…" : "No matching reply yet.");
      return v_flex().flex_1().min_w(0).gap(8)
        .child(h_flex().gap(8).items_center().child(div().text_size(12).text_color(t.muted).child(label))
          .child(div().truncate().font_semibold().child(job[key].label)))
        .child(v_flex().id("delegate-text-" + key).h(340).p(10).rounded(6).bg(t.background).overflow_y_scrollbar()
          .child(div().w_full().flex_none().text_size(13).line_height("20px").child(text))
          .when(!!reply?.truncated, el => el.child(div().text_color(t.dim).child("First 24,000 characters shown."))));
    };
    return v_flex().w_full().p(16).gap(12).text_color(t.foreground).text_size(13)
      .child(h_flex().items_center().gap(6)
        .child(div().font_semibold().text_size(14).child("Delegation"))
        .child(div().flex_1().truncate().text_size(12).text_color(t.muted).child(this.error || phase || ""))
        .when(!!job, el => el.child(control("delegate-refresh", "Refresh", "Read replies again", () => this.clear(), t)))
        .child(control("delegate-close", glyph("x", 15), "Close", () => closeOverlay(this.overlay), t)))
      .when(!job, el => el.child(div().child("This delegation is no longer available here.")))
      .when(!!job, el => el.child(h_flex().w_full().gap(12)
        .child(column("worker", "Worker")).child(column("supervisor", "Supervisor"))));
  }
}
