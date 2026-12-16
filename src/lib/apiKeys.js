// API key helpers: generate, hash, and compare secrets safely.
//
// A key looks like:  gwk_3q2-7Yb0X...  (prefix "gwk_" + 43 random chars)
//   - 32 random bytes = 256 bits of entropy, so guessing one is hopeless.
//   - We store only its SHA-256 hash. If the database leaks, the attacker
//     gets hashes they can't turn back into working keys.
//   - We also store the first 12 chars ("prefix") so humans can tell keys
//     apart in the dashboard without seeing the secret.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

export const KEY_PREFIX = 'gwk_';
const KEY_PATTERN = /^gwk_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_LENGTH = 12;

/** SHA-256 of the key, hex encoded (64 chars). Deterministic, so we can look it up. */
export function hashApiKey(key) {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Create a brand-new key. The plaintext `key` must be shown once and never stored. */
export function generateApiKey() {
  // base64url uses only A-Z a-z 0-9 - _ : safe in headers and URLs, no padding.
  const key = KEY_PREFIX + randomBytes(32).toString('base64url');
  return { key, prefix: key.slice(0, DISPLAY_PREFIX_LENGTH), hash: hashApiKey(key) };
}

/** Cheap format check, so obvious junk never reaches the database. */
export function looksLikeApiKey(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

/**
 * Compare two secrets in constant time.
 * A normal `a === b` stops at the first different character, so response
 * timing leaks how much of a guess was right. Hashing first makes both
 * buffers the same length, which timingSafeEqual requires.
 */
export function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}
