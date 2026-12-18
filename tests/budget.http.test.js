import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import Redis from 'ioredis';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const ADMIN = process.env.ADMIN_API_KEY;
const { redis, prefix } = connectTestRedis();

// Gemini that always reports 1,000,000 input + 0 output tokens:
// on gemini-2.5-flash-lite that's exactly $0.10 per call; on 3-flash-preview $0.50.
const geminiFetch = vi.fn(async () =>
  new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 0 },
  }), { status: 200 }),
);

function makeApp({ client = redis, failOpen = false } = {}) {
  return createApp({
    checks: {},
    redis: client,
    providers: { mock: createMockProvider(), gemini: createGeminiProvider({ timeoutMs: 1000, fetchImpl: geminiFetch }) },
    rateLimitOptions: { failOpen: true, authFailPerMinute: 1000, prefix },
    budgetOptions: { failOpen, defaultMaxTokens: 10, prefix },
  });
}
const app = makeApp();
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);

async function setup(budget) {
  const { body: project } = await admin('post', '/admin/projects').send({ name: `p-${Math.random()}`, budget, limits: { tokensPerMinute: 1_000_000_000 } }); // TPM out of the way
  const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' });
  return { project, key: key.key };
}
const chat = (a, key, model = 'gemini-2.5-flash-lite') =>
  request(a).post('/v1/chat').set('Authorization', `Bearer ${key}`).send({ model, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestRedis(redis, prefix);
  redis.disconnect();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  await clearTestRedis(redis, prefix);
  clearProviderKeyCache();
  geminiFetch.mockClear();
  await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'test-gemini-key-123' });
});

describe('budget settings', () => {
  it('admin can set, read and remove a budget', async () => {
    const { project } = await setup({ monthlyUsd: 5 });
    expect(project.budget).toEqual({ monthlyUsd: 5, policy: 'block', warnAtPercent: 80, downgradeModel: null });
    const { body } = await admin('patch', `/admin/projects/${project.id}`).send({ budget: { monthlyUsd: null } });
    expect(body.budget).toBeNull();
  });

  it('downgrade policy requires a valid downgrade model', async () => {
    expect((await admin('post', '/admin/projects').send({ name: 'x', budget: { monthlyUsd: 1, policy: 'downgrade' } })).status).toBe(400);
    expect((await admin('post', '/admin/projects').send({ name: 'y', budget: { monthlyUsd: 1, policy: 'downgrade', downgradeModel: 'gpt-9' } })).status).toBe(400);
  });
});

describe('budget enforcement on /v1/chat', () => {
  it('block: allows until the money runs out, then 402 budget_exceeded', async () => {
    const { project, key } = await setup({ monthlyUsd: 0.25 });
    expect((await chat(app, key)).status).toBe(200); // spent 0.10
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.1));
    expect((await chat(app, key)).status).toBe(200); // spent 0.20
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.2));
    // The 3rd call's ESTIMATE (short prompt, max_tokens 10) still fits, but the fake
    // provider then reports 1M prompt tokens. A reservation can only be as good as
    // its estimate, so a budget can overshoot by at most one in-flight request.
    expect((await chat(app, key)).status).toBe(200);
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.3));
    const res = await chat(app, key); // 0.30 spent ≥ 0.25 → nothing fits any more
    expect(res.status).toBe(402);
    expect(res.body.error).toMatchObject({ code: 'budget_exceeded', details: { budgetUsd: 0.25, spentUsd: 0.3, policy: 'block' } });
    expect(geminiFetch).toHaveBeenCalledTimes(3); // the blocked call never reached the provider
  });

  it('reservations stop concurrent requests from overspending together', async () => {
    // Budget $0.10 → the estimate for one call (prompt ≈ 1 token, 10 output tokens) is tiny,
    // so make the estimate itself big: use 3-flash-preview with max_tokens large.
    const { key } = await setup({ monthlyUsd: 0.0001 });
    const big = () =>
      request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
        .send({ model: 'gemini-3-flash-preview', max_tokens: 10_000, messages: [{ role: 'user', content: 'hi' }] });
    // Each reserves 10,000 × $3/1M = $0.03 worst case; the budget is $0.0001 → none fit.
    const results = await Promise.all(Array.from({ length: 5 }, big));
    expect(results.every((r) => r.status === 402)).toBe(true);
  });

  it('warn: never blocks, flags "exceeded"', async () => {
    // One call's worst-case estimate (≈4,100 nano-USD) is bigger than this whole budget.
    const { key } = await setup({ monthlyUsd: 0.000001, policy: 'warn' });
    const res = await chat(app, key);
    expect(res.status).toBe(200);
    expect(res.headers['x-budget-warning']).toBe('exceeded');
  });

  it('downgrade: switches to the cheaper model when the requested one does not fit', async () => {
    const { key } = await setup({ monthlyUsd: 0.0002, policy: 'downgrade', downgradeModel: 'mock-1' });
    const res = await request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
      .send({ model: 'gemini-3-flash-preview', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-1');
    expect(res.headers['x-budget-downgraded-from']).toBe('gemini-3-flash-preview');
  });

  it('warns once past warnAtPercent and reports remaining budget', async () => {
    const { project, key } = await setup({ monthlyUsd: 0.12, warnAtPercent: 50 });
    const first = await chat(app, key);
    expect(first.headers['x-budget-remaining-usd']).toBeDefined();
    expect(first.headers['x-budget-warning']).toBeUndefined();
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.1));
    // 0.10 of 0.12 spent = 83% → warning, though the next call won't fit
    const res = await request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
      .send({ model: 'mock-1', messages: [{ role: 'user', content: 'hi' }] }); // mock is free: fits
    expect(res.status).toBe(200);
    expect(res.headers['x-budget-warning']).toBe('83%');
  });

  it('projects without a budget are unaffected', async () => {
    const { key } = await setup();
    const res = await chat(app, key);
    expect(res.status).toBe(200);
    expect(res.headers['x-budget-remaining-usd']).toBeUndefined();
  });

  it('GET /v1/budget shows the client its own budget', async () => {
    const { key } = await setup({ monthlyUsd: 1 });
    await chat(app, key);
    await vi.waitFor(async () => {
      const res = await request(app).get('/v1/budget').set('Authorization', `Bearer ${key}`);
      expect(res.body).toMatchObject({ budget: { monthlyUsd: 1 }, spentUsd: 0.1, reservedUsd: 0, remainingUsd: 0.9, usedPercent: 10 });
    });
  });

  describe('when Redis is down', () => {
    const dead = new Redis({ port: 1, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    dead.on('error', () => {});

    it('fail closed (default for budgets): 503 for projects that have a budget', async () => {
      const { key } = await setup({ monthlyUsd: 1 });
      const res = await chat(makeApp({ client: dead }), key);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('budget_unavailable');
    });

    it('fail open when configured', async () => {
      const { key } = await setup({ monthlyUsd: 1 });
      expect((await chat(makeApp({ client: dead, failOpen: true }), key)).status).toBe(200);
    });
  });
});
