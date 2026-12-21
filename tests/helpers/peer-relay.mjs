// Invoked only by test_peer_core.py after it verifies the disposable core.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { events, functionsFrom } from "../mod-view.mjs";

const [python, source, target, task] = process.argv.slice(2);
const { HC_SESSION, HOME, HC_SOCKET, HC_TERMINAL_ID } = process.env;
assert.match(HC_SESSION, /^loopy-test-[\w-]+$/);
assert.equal(HOME, "/tmp/" + HC_SESSION);
assert.equal(process.cwd(), HOME);
assert.ok(!HC_SOCKET && !HC_TERMINAL_ID);

const mod = name => new URL("../../mods/loopy-sessions/" + name + ".js", import.meta.url);
const run = promisify(execFile);
async function command(exe, args) {
  const { stdout } = await run(exe, args, { timeout: 12000 });
  return { code: 0, stdout };
}
const hc = args => command("hc", args);
const { read, agents } = functionsFrom(mod("reader"), {
  appHome: () => fileURLToPath(new URL("../..", import.meta.url)),
  exec: (exe, args) => {
    assert.equal(exe, "python3");
    assert.equal(JSON.parse(args.at(-1)).op, "peer-answer");
    return command(python, args);
  },
}, ["read", "agents"]);

// Supply only the desktop's local terminal roster. Initial checks and every
// handoff revalidate identities, foreground agents and turns with real hc get.
const roster = [source, target].map(ref => {
  const [address, agent, pid, created] = ref.split(".");
  return { address, agent, pid: Number(pid), created: Number(created) };
});
const { choices, verify, recheck, environment } = functionsFrom(mod("message"), {
  agents, hc, localTerminals: () => roster, window: () => ({ platform: "linux" }), settings: () => ({}),
}, ["choices", "verify", "recheck", "environment"]);
const [from, to] = choices();
const initial = {}, where = environment();
for (const t of [from, to]) assert.equal(await verify(where, t, {}, initial), null);
assert.equal(initial[from.address].relay, true);
const { exchange } = functionsFrom(mod("relay"), { hc, read, randomUUID }, ["exchange"]);
await exchange(events().cx, where, from, to, task, initial, recheck(where));
