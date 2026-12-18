import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRateLimiter } from '../src/services/rateLimiter.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const { redis, prefix } = connectTestRedis();
const limiter = createRateLimiter(redis, { prefix });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeAll(() => redis.ping());
beforeEach(() => clearTestRedis(redis, prefix));
afterAll(async () => {
  await clearTestRedis(redis, prefix);
  redis.disconnect();
});

describe('token bucket (Redis + Lua)', () => {
  it('allows `capacity` requests, then refuses with a retry hint', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await limiter.take('b1', 5);
      expect(r.allowed).toBe(true);
      expect(r.remaining).toBe(4 - i);
    }
    const denied = await limiter.take('b1', 5);
    expect(denied.allowed).toBe(false);
    // 5/min = 1 token every 12 s
    expect(denied.retryAfterMs).toBeGreaterThan(11_000);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(12_000);
  });

  it('refills continuously over time', async () => {
    // 600/min = 10 per second. Take tokens until the first refusal...
    let denied = null;
    for (let i = 0; i < 2000 && !denied; i++) {
      const r = await limiter.take('b2', 600);
      if (!r.allowed) denied = r;
    }
    expect(denied).not.toBeNull();
    expect(denied.retryAfterMs).toBeLessThanOrEqual(100); // next token within 0.1 s
    // ...then wait: tokens come back continuously.
    await sleep(250);
    expect((await limiter.take('b2', 600)).allowed).toBe(true);
  });

  it('is atomic: 100 concurrent requests against a limit of 50 → exactly 50 allowed', async () => {
    const results = await Promise.all(Array.from({ length: 100 }, () => limiter.take('race', 50)));
    expect(results.filter((r) => r.allowed)).toHaveLength(50);
  });

  it('sets an expiry so idle buckets disappear', async () => {
    await limiter.take('ttl', 60);
    const ttl = await redis.pttl(`${prefix}ttl`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(2000); // 1 token missing at 1/s, + 1 s margin
  });
});

describe('project limits (RPM + post-paid TPM)', () => {
  const limits = { rpm: 100, tpm: 1000 };

  it('check() passes while both buckets have room', async () => {
    const r = await limiter.check('p1', limits);
    expect(r).toMatchObject({ allowed: true, requests: { limit: 100, remaining: 99 }, tokens: { limit: 1000, remaining: 1000 } });
  });

  it('charging actual tokens can push the token bucket into debt, which blocks new requests', async () => {
    await limiter.charge('p2', limits, 1500); // one huge answer: 500 tokens of debt
    const r = await limiter.check('p2', limits);
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('tokens');
    expect(r.tokens.remaining).toBe(0);
    // Needs to refill 500 + 1 tokens at 1000/60 per second ≈ 30 s
    expect(r.tokens.retryAfterMs).toBeGreaterThan(29_000);
    expect(r.tokens.retryAfterMs).toBeLessThan(31_000);
  });

  it('request limit applies independently', async () => {
    for (let i = 0; i < 3; i++) expect((await limiter.check('p3', { rpm: 3, tpm: 1000 })).allowed).toBe(true);
    const r = await limiter.check('p3', { rpm: 3, tpm: 1000 });
    expect(r).toMatchObject({ allowed: false, reason: 'requests' });
  });

  it('limits are per project', async () => {
    await limiter.charge('noisy', limits, 5000);
    expect((await limiter.check('noisy', limits)).allowed).toBe(false);
    expect((await limiter.check('quiet', limits)).allowed).toBe(true);
  });
});
