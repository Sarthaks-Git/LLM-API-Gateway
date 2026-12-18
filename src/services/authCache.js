// Short-lived, in-process cache of successful API key lookups.
//
// Without it, EVERY /v1 request makes two MongoDB reads (key + project) before
// doing any real work. Load tests showed those reads were the biggest single
// cost per request. With it, a busy key costs two Mongo reads per TTL window.
//
// The trade-off is freshness: a change made through the admin API on THIS
// instance clears the cache immediately, but another instance may keep using
// a cached entry until it expires. So the TTL is the worst-case delay before a
// revoked key or disabled project stops working everywhere. Keep it short.
//
// Only SUCCESSFUL lookups are cached. Caching misses would let anyone fill the
// memory by sending random keys.

const MAX_ENTRIES = 10_000;

let ttlMs = 0; // 0 = cache disabled
const entries = new Map(); // keyHash -> { value, expiresAt }

/** Set the TTL (createApp calls this from config). Also empties the cache. */
export function configureAuthCache({ ttlMs: ms = 0 } = {}) {
  ttlMs = ms;
  entries.clear();
}

export function getCachedAuth(hash, now = Date.now()) {
  if (!ttlMs) return null;
  const hit = entries.get(hash);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    entries.delete(hash);
    return null;
  }
  return hit.value;
}

export function setCachedAuth(hash, value, now = Date.now()) {
  if (!ttlMs) return;
  // Map keeps insertion order, so the first key is the oldest. Evicting it
  // bounds memory without a full LRU implementation.
  if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
  entries.set(hash, { value, expiresAt: now + ttlMs });
}

/** Called after any admin change to keys or projects. Clearing everything is
 *  simple and safe: admin writes are rare, reads are constant. */
export function invalidateAuthCache() {
  entries.clear();
}
