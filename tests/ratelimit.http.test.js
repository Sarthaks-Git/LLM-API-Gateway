import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import Redis from 'ioredis';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const ADMIN = process.env.ADMIN_API_KEY;
const { redis, prefix } = connectTestRedis();

function makeApp({ failOpen = true, authFailPerMinute = 1000, client = redis } = {}) {
  return createApp({
    checks: {},
    providers: { mock: createMockProvider() },
    redis: client,
    rateLimitOptions: { failOpen, authFailPerMinute, prefix },
  });
}

const app = makeApp();
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);
const chat = (a, key, content = 'hello') =>
  request(a).post('/v1/chat').set('Authorization', `Bearer ${key}`).send({ model: 'mock-1', messages: [{ role: 'user', content }] });

async function projectWithKey(limits) {
  const { body: project } = await admin('post', '/admin/projects').send({ name: `p-${Math.random()}`, limits });
  const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' });
  return key.key;
}

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestRedis(redis, prefix);
  redis.disconnect();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  await clearTestRedis(redis, prefix);
});

describe('rate limiting on /v1/chat', () => {
  it('requests per minute: 429 with Retry-After once the limit is used up', async () => {
    const key = await projectWithKey({ requestsPerMinute: 2 });
    const first = await chat(app, key);
    expect(first.status).toBe(200);
    expect(first.headers['x-ratelimit-limit-requests']).toBe('2');
    expect(first.headers['x-ratelimit-remaining-requests']).toBe('1');
    expect(first.headers['x-ratelimit-limit-tokens']).toBe('100000');

    expect((await chat(app, key)).status).toBe(200);
    const third = await chat(app, key);
    expect(third.status).toBe(429);
    expect(third.body.error).toMatchObject({ code: 'rate_limited', details: { limit: 'requests' } });
    expect(Number(third.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(third.headers['retry-after'])).toBeLessThanOrEqual(30); // 2/min → one every 30 s
  });

  it('tokens per minute: actual usage is charged after the response and blocks once in debt', async () => {
    const key = await projectWithKey({ tokensPerMinute: 10 });
    const long = 'a long prompt that will certainly use more than ten tokens in total';
    expect((await chat(app, key, long)).status).toBe(200); // allowed: bucket was full
    // The charge happens just after the response; the next request then sees the debt.
    await vi.waitFor(async () => {
      const res = await chat(app, key);
      expect(res.status).toBe(429);
      expect(res.body.error.details.limit).toBe('tokens');
    });
  });

  it('limits are per project', async () => {
    const small = await projectWithKey({ requestsPerMinute: 1 });
    const other = await projectWithKey({ requestsPerMinute: 1 });
    expect((await chat(app, small)).status).toBe(200);
    expect((await chat(app, small)).status).toBe(429);
    expect((await chat(app, other)).status).toBe(200);
  });

  describe('when Redis is down', () => {
    // A client pointed at a closed port that fails commands immediately.
    const dead = new Redis({ port: 1, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    dead.on('error', () => {});

    it('fail open (default): requests still go through, without limit headers', async () => {
      const key = await projectWithKey({ requestsPerMinute: 1 });
      const a = makeApp({ client: dead, failOpen: true });
      for (let i = 0; i < 3; i++) {
        const res = await chat(a, key);
        expect(res.status).toBe(200);
        expect(res.headers['x-ratelimit-limit-requests']).toBeUndefined();
      }
    });

    it('fail closed: 503 rate_limiter_unavailable', async () => {
      const key = await projectWithKey();
      const res = await chat(makeApp({ client: dead, failOpen: false }), key);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('rate_limiter_unavailable');
    });
  });
});

describe('failed-auth throttling per IP', () => {
  it('after N wrong keys, the IP gets 429 even before the database is checked', async () => {
    const a = makeApp({ authFailPerMinute: 3 });
    const good = await projectWithKey();
    for (let i = 0; i < 3; i++) expect((await chat(a, 'gwk_' + 'x'.repeat(43))).status).toBe(401);
    const blocked = await chat(a, 'gwk_' + 'x'.repeat(43));
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('too_many_auth_failures');
    expect(blocked.headers['retry-after']).toBeDefined();
    // Throttled by IP, so even a valid key from that IP waits (this stops key scanning).
    expect((await chat(a, good)).status).toBe(429);
  });

  it('successful requests do not count as failures', async () => {
    const a = makeApp({ authFailPerMinute: 2 });
    const good = await projectWithKey();
    for (let i = 0; i < 5; i++) expect((await chat(a, good)).status).toBe(200);
  });
});
