// Only idle previews belong to the cache. A pane takes exclusive ownership
// before checking the asset on disk and puts it back when the tab is released.
export class ImageCache {
  constructor(discard, { maxEntries = 8, maxBytes = 32 * 1024 * 1024, ttl = 5 * 60 * 1000, now = Date.now } = {}) {
    this.discard = discard;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.ttl = ttl;
    this.now = now;
    this.items = new Map();
    this.bytes = 0;
  }

  async cleanup(dir) {
    // Eviction must not delay an open. Normal preview pruning handles leftovers.
    if (!dir) return;
    try { await this.discard(dir); } catch {}
  }

  remove(key) {
    const entry = this.items.get(key);
    if (!entry) return;
    this.items.delete(key);
    this.bytes -= entry.bytes;
    return entry.media;
  }

  drop(key) {
    this.cleanup(this.remove(key)?.dir);
  }

  prune(now) {
    for (const [key, entry] of this.items) {
      if (entry.until <= now || this.items.size > this.maxEntries || this.bytes > this.maxBytes) this.drop(key);
    }
  }

  take(key) {
    this.prune(this.now());
    return this.remove(key);
  }

  put(media, bytes) {
    const { cacheKey, dir, file, displayWidth, displayHeight } = media;
    if (bytes === undefined && displayWidth > 0 && displayHeight > 0)
      bytes = Math.max(displayWidth * displayHeight * 4, media.info?.size ?? 0);
    // Reject an oversized preview before it can evict usable entries.
    if (!dir || !file || !cacheKey || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.maxBytes) {
      this.cleanup(dir);
      return;
    }
    // Reinsert at the newest end of the Map.
    const previous = this.remove(cacheKey);
    if (previous && previous.dir !== dir) this.cleanup(previous.dir);
    const now = this.now();
    this.items.set(cacheKey, { media, bytes, until: now + this.ttl });
    this.bytes += bytes;
    this.prune(now);
  }
}
