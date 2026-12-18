// Rate limiting with Redis token buckets.
//
// Two limits per project, both "per minute":
//   requests  (RPM): every request costs 1 before it runs.
//   tokens    (TPM): LLM tokens aren't known until the answer is done, so this
//                    bucket is "post-paid": a request may start while the bucket
//                    is positive, and the ACTUAL tokens are charged afterwards
//                    (possibly pushing it into debt, which blocks new requests
//                    until it refills). This is how large APIs do token limits.
//
// Redis is shared by every gateway instance, so limits hold across a cluster.
import { readFileSync } from 'node:fs';

const LUA = readFileSync(new URL('../lib/lua/tokenBucket.lua', import.meta.url), 'utf8');

/**
 * @param {import('ioredis').Redis} redis
 * @param {object} [opts]
 * @param {string} [opts.prefix]  key namespace (tests use their own)
 */
export function createRateLimiter(redis, { prefix = 'rl:' } = {}) {
  prefix ??= 'rl:';
  // defineCommand sends the script once and then calls it by its SHA1
  // (EVALSHA), so the script body isn't re-sent on every request.
  if (!redis.tokenBucket) redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: LUA });

  async function bucket(key, perMinute, required, cost) {
    const [allowed, remaining, retryAfterMs] = await redis.tokenBucket(
      prefix + key,
      perMinute,
      perMinute / 60,
      required,
      cost,
    );
    return { allowed: allowed === 1, limit: perMinute, remaining: Math.max(0, remaining), retryAfterMs };
  }

  return {
    /** Before a request: take 1 request token; require the token bucket not to be in debt. */
    async check(projectId, { rpm, tpm }) {
      const requests = await bucket(`req:${projectId}`, rpm, 1, 1);
      if (!requests.allowed) return { allowed: false, reason: 'requests', requests };
      const tokens = await bucket(`tok:${projectId}`, tpm, 1, 0);
      if (!tokens.allowed) return { allowed: false, reason: 'tokens', requests, tokens };
      return { allowed: true, requests, tokens };
    },

    /** After a request: charge the LLM tokens it actually used (may go into debt). */
    async charge(projectId, { tpm }, usedTokens) {
      if (usedTokens > 0) await bucket(`tok:${projectId}`, tpm, -1e15, usedTokens); // required = "always allow"
    },

    /** Generic single bucket (used for failed-auth throttling). */
    take: (key, perMinute) => bucket(key, perMinute, 1, 1),
    /** Would a request be allowed? (needs 1 token, removes none) */
    peek: (key, perMinute) => bucket(key, perMinute, 1, 0),
  };
}
