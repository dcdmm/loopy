import test from "node:test";
import assert from "node:assert/strict";
import { ImageCache } from "../mods/file-editor/image-cache.js";

const image = (cacheKey, dir = cacheKey, size = 12) => ({
  cacheKey, dir, file: dir + "/image.png", displayWidth: 4, displayHeight: 2, info: { size },
});

function fixture(options) {
  const discarded = [];
  let now = 0;
  const cache = new ImageCache(async dir => { discarded.push(dir); }, { now: () => now, ...options });
  return { cache, discarded, tick: ms => { now += ms; } };
}

test("taking a preview removes it before another pane can claim or evict it", () => {
  const { cache, discarded } = fixture();
  const a = image("guest/a", "one");
  cache.put(a);
  assert.equal(cache.take(a.cacheKey), a);
  assert.equal(cache.take(a.cacheKey), undefined);
  cache.put(image(a.cacheKey, "two"));
  cache.drop(a.cacheKey);
  cache.drop(a.cacheKey);
  assert.deepEqual(discarded, ["two"]);
  cache.put(a);
  assert.equal(cache.take(a.cacheKey), a);
});

test("the most recently released eight previews survive, with one version per key", () => {
  const { cache, discarded } = fixture();
  for (let i = 0; i < 8; i++) cache.put(image("item" + i));
  cache.put(cache.take("item0"));
  cache.put(image("item8"));
  cache.put(image("item0", "replacement"));
  assert.deepEqual(discarded, ["item1", "item0"]);
  assert.equal(cache.take("item0").dir, "replacement");
  assert.equal(cache.take("item1"), undefined);
});

test("the byte budget accounts for the larger of displayed RGBA and file size", () => {
  const { cache, discarded } = fixture({ maxBytes: 80 });
  const a = image("a"), b = image("b", "b", 48);
  cache.put(a); // 32 bytes of pixels
  cache.put(b); // 48 bytes on disk
  assert.deepEqual(discarded, []);
  cache.put(image("c"));
  assert.deepEqual(discarded, ["a"]);
  assert.equal(cache.take("b"), b);
  cache.put(a);
  assert.equal(cache.take("c").dir, "c");
  assert.deepEqual(discarded, ["a"]);
});

test("one oversized preview cannot evict usable entries or exceed the default 32 MiB limit", () => {
  const { cache, discarded } = fixture();
  cache.put(image("small"));
  cache.put(image("large", "large", 32 * 1024 * 1024 + 1));
  cache.put({ ...image("wide"), displayWidth: 4096, displayHeight: 2049 });
  assert.deepEqual(discarded, ["large", "wide"]);
  assert.equal(cache.take("small").dir, "small");
});

test("five idle minutes expire a preview on the next lookup without a timer", () => {
  const { cache, discarded, tick } = fixture();
  cache.put(image("old"));
  cache.put(image("recent"));
  tick(299999);
  cache.put(cache.take("recent"));
  tick(1);
  assert.deepEqual(discarded, []);
  assert.equal(cache.take("old"), undefined);
  assert.deepEqual(discarded, ["old"]);
  assert.equal(cache.take("recent").dir, "recent");
});

test("a failed cleanup cannot block reuse of a newer image", () => {
  const cache = new ImageCache(async () => { throw Error("busy"); }, { maxEntries: 1 });
  cache.put(image("old"));
  cache.put(image("new"));
  assert.equal(cache.take("new").dir, "new");
  assert.equal(cache.take("old"), undefined);
});
