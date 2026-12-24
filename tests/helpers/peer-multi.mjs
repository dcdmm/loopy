// Run by test_peer_core.py in its verified, disposable Herdr Core.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { events, functionsFrom } from "../mod-view.mjs";

const { HC_SESSION, HOME, HC_SOCKET, HC_TERMINAL_ID } = process.env;
assert.match(HC_SESSION, /^loopy-test-[\w-]+$/);
assert.equal(HOME, "/tmp/" + HC_SESSION);
assert.equal(process.cwd(), HOME);
assert.ok(!HC_SOCKET && !HC_TERMINAL_ID);

const [first, middle, last, draft, mode] = process.argv.slice(2);
const roster = [first, middle, last].map((ref, index) => {
  const [address, agent, pid, created] = ref.split(".");
  const done = mode === "completed" && index !== 1;
  return { address, agent, pid: Number(pid), created: Number(created), status: done ? "done" : "idle", turn: done ? 1 : 0 };
});
const selected = [roster[0].address, roster[2].address];
const sent = [], closed = [];
const run = promisify(execFile);
const mod = name => new URL("../../mods/loopy-sessions/" + name + ".js", import.meta.url);
const host = {
  localTerminals: () => roster, window: () => ({ platform: "linux" }), settings: () => ({}),
  checking: () => false, closeOverlay: id => closed.push(id), notify() {},
  TextareaState: { new: () => ({ value: () => draft, on() {}, focus() {}, release() {} }) },
  hc: async args => {
    if (args[0] === "send") {
      const address = args.at(-2);
      sent.push(address);
      assert.ok(selected.includes(address));
      const guard = mode === "completed" ? [] : ["--if", "idle"];
      assert.deepEqual([...args], ["send", "--json", ...guard, "--", address, preview]);
    } else {
      assert.equal(args[0], "get");
    }
    const { stdout } = await run("hc", args, { timeout: 12000 });
    return { code: 0, stdout };
  },
};
const { AgentMessage } = functionsFrom(mod("message"), {
  ...host, ...functionsFrom(mod("reader"), { ...host, spaces: () => [] }, ["agents", "environment", "projectAddresses"]),
  ...functionsFrom(mod("draft"), host, ["compose", "receiveDraft", "collapseDraft"]),
  ...functionsFrom(mod("relay"), host, ["sendToAgent"]),
}, ["AgentMessage"]);

const { cx, settle } = events();
const attachments = mode === "attachments" ? [
  { label: "src/", source: "Folder · /repo/src" },
  { label: "t1", source: "Terminal · t1", text: "check\r\n失败" },
] : [];
const view = new AgentMessage({ overlay: "selection", agentMessage: { attachments } });
assert.equal(view.options.length, 3);
// Leave the middle terminal unchecked. Repeated submits must not duplicate a paste.
view.choose(view.options[0], cx);
view.choose(view.options[2], cx);
view.send(cx, true);
const preview = view.preview.body;
if (!attachments.length) assert.equal(preview, draft);
assert.deepEqual(sent, []);
view.send(cx);
view.send(cx);
await settle();
assert.deepEqual(sent.sort(), selected.sort());
assert.deepEqual(closed, ["selection"]);
view.close();
