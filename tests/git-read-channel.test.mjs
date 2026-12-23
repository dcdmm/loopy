import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { events, functionsFrom } from "./mod-view.mjs";

const source = new URL("../mods/git-diff/read-channel.js", import.meta.url);
const endpoint = { port: 52000, hello: "a".repeat(64), key: "b".repeat(64) };

test("the mod-local Timeline and Git transports stay identical", () => {
  assert.equal(readFileSync(source, "utf8"), readFileSync(new URL("../loopy-timeline/read-channel.js", source), "utf8"));
});

function fixture({ refuse = 0, greeting = endpoint.hello, failure } = {}) {
  const { cx, settle } = events();
  let now = 0;
  cx.sleep = async () => {};
  const calls = [], links = [];
  const { ReadChannel } = functionsFrom(source, {
    Date: { now: () => now }, appHome: () => "C:/app",
    exec: async (_, args, { cwd }) => {
      calls.push([cwd, ...args.slice(-3)]);
      return { code: 0, stdout: JSON.stringify([endpoint, "cold"]) };
    },
    connect: async (host, port) => {
      assert.equal(host, "127.0.0.1");
      assert.equal(port, endpoint.port);
      if (refuse-- > 0) throw Error("not forwarded yet");
      const chunks = [greeting.slice(0, 8), greeting.slice(8) + "\n"];
      const link = {
        closed: false, writes: [], close() { this.closed = true; },
        async write(text) {
          this.writes.push(text);
          if (this.writes.length > 1 && !failure) chunks.push('"w', 'arm"\n');
        },
        async read() { return chunks.length ? new TextEncoder().encode(chunks.shift()) : null; },
      };
      links.push(link);
      return link;
    },
  }, ["ReadChannel"]);
  const client = new ReadChannel();
  const read = (cwd = "/repo") => client.read(cx, cwd, cwd, ["work", "fixed"], ["unstaged", "a.ts"]);
  return { calls, links, client, read, settle, advance(ms) { now += ms; } };
}

test("a slow WSL forward never holds the first result or queues a second file behind a busy reader", async () => {
  const f = fixture({ refuse: 2 });
  const first = f.read();
  assert.equal(await f.read(), undefined);
  assert.equal(await first, "cold");
  await f.settle();
  const second = f.read();
  assert.equal(await f.read(), undefined);
  assert.equal(await second, "warm");
  assert.deepEqual(f.links[0].writes, [endpoint.key + "\n", '["unstaged","a.ts"]\n']);
  assert.equal(f.calls.length, 1);
  f.advance(40000);
  assert.equal(await f.read(), "cold");
  await f.settle();
  assert.ok(f.links[0].closed);
  assert.equal(await f.read("/other"), "cold");
  await f.settle();
  assert.ok(f.links[1].closed);
  f.client.close();
  assert.ok(f.links[2].closed);
});

test("a wrong greeting gets no key, a broken socket falls back, and closing cancels late connections", async () => {
  const bad = fixture({ greeting: "c".repeat(64) });
  assert.equal(await bad.read(), "cold");
  await bad.settle();
  assert.deepEqual(bad.links[0].writes, []);
  assert.ok(bad.links[0].closed);
  assert.equal(await bad.read(), undefined);
  const broken = fixture({ failure: true });
  await broken.read();
  await broken.settle();
  assert.equal(await broken.read(), undefined);
  assert.ok(broken.links[0].closed);
  assert.equal(await broken.read(), undefined);
  assert.equal(broken.calls.length, 1);
  const late = fixture();
  const request = late.read();
  late.client.close();
  await request;
  await late.settle();
  assert.equal(late.links.length, 0);
});
