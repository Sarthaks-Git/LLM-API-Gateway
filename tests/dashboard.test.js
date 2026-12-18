import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { Project } from '../src/models/Project.js';
import { truncate } from '../src/services/dashboard.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const app = createApp({ checks: {}, providers: { mock: createMockProvider() } });
const get = (url) => request(app).get(url).set('Authorization', `Bearer ${ADMIN}`);

const T0 = new Date('2026-12-10T10:00:00Z');
const at = (min) => new Date(T0.getTime() + min * 60_000);
const RANGE = `from=${T0.toISOString()}&to=${at(180).toISOString()}`;

let alpha, beta;

function row(project, over = {}) {
  return {
    projectId: project._id,
    keyId: new mongoose.Types.ObjectId(),
    requestId: crypto.randomUUID(),
    model: 'mock-1',
    provider: 'mock',
    status: 'success',
    httpStatus: 200,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    costNanoUsd: 1000,
    latencyMs: 100,
    stream: false,
    createdAt: at(5),
    ...over,
  };
}

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  [alpha, beta] = await Project.create([{ name: 'alpha' }, { name: 'beta' }]);
  const rows = [];
  // alpha: 100 successes in hour 1 with latencies 1..100 ms
  for (let i = 1; i <= 100; i++) rows.push(row(alpha, { latencyMs: i, createdAt: at(i % 60) }));
  // alpha: 2 errors in hour 2 (a slow timeout must NOT affect latency percentiles)
  rows.push(row(alpha, { status: 'error', httpStatus: 504, errorCode: 'provider_timeout', latencyMs: 30_000, costNanoUsd: 0, createdAt: at(70) }));
  rows.push(row(alpha, { status: 'error', httpStatus: 429, errorCode: 'rate_limited', latencyMs: 1, costNanoUsd: 0, createdAt: at(75) }));
  // beta: 3 expensive requests served by a fallback, in hour 3
  for (let i = 0; i < 3; i++) {
    rows.push(row(beta, { model: 'mock-2', provider: 'mock-backup', fallbackFrom: 'mock-1', costNanoUsd: 1_000_000, createdAt: at(130 + i) }));
  }
  // outside the range: ignored
  rows.push(row(beta, { createdAt: at(-5) }));
  await UsageLog.insertMany(rows);
});

describe('GET /admin/dashboard/overview', () => {
  it('computes totals, error rate, latency percentiles (successes only) and fallbacks', async () => {
    const res = await get(`/admin/dashboard/overview?${RANGE}`);
    expect(res.status).toBe(200);
    const { totals } = res.body;
    expect(totals).toMatchObject({ requests: 105, errors: 2, fallbacks: 3, promptTokens: 1050, completionTokens: 525 });
    expect(totals.errorRate).toBeCloseTo(2 / 105, 4);
    expect(totals.costUsd).toBeCloseTo((100 * 1000 + 3 * 1_000_000) / 1e9, 9);
    // successes: 1..100 ms (alpha) + three 100 ms (beta). The 30 s timeout is excluded.
    expect(totals.latencyMs.p50).toBeGreaterThanOrEqual(49);
    expect(totals.latencyMs.p50).toBeLessThanOrEqual(53);
    expect(totals.latencyMs.p99).toBeLessThanOrEqual(100);
  });

  it('breaks down by provider, model, project (with names) and error code', async () => {
    const { body } = await get(`/admin/dashboard/overview?${RANGE}`);
    expect(body.byProvider.map((p) => [p.provider, p.requests])).toEqual([['mock', 102], ['mock-backup', 3]]);
    expect(body.byModel[0]).toMatchObject({ model: 'mock-2', requests: 3 }); // most expensive first
    expect(body.byProject.map((p) => [p.name, p.requests])).toEqual([['beta', 3], ['alpha', 102]]);
    expect(body.errorsByCode).toHaveLength(2);
    expect(body.errorsByCode).toEqual(expect.arrayContaining([
      { code: 'provider_timeout', count: 1 },
      { code: 'rate_limited', count: 1 },
    ]));
  });

  it('filters by projectId', async () => {
    const { body } = await get(`/admin/dashboard/overview?${RANGE}&projectId=${beta.id}`);
    expect(body.totals).toMatchObject({ requests: 3, errors: 0, fallbacks: 3 });
    expect(body.byProject).toHaveLength(1);
  });

  it('returns zeros for an empty window', async () => {
    const { body } = await get('/admin/dashboard/overview?from=2020-01-01&to=2020-01-02');
    expect(body.totals).toMatchObject({ requests: 0, errorRate: 0, costUsd: 0, latencyMs: { p50: null, p95: null, p99: null } });
  });
});

describe('GET /admin/dashboard/timeseries', () => {
  it('returns one point per hour, including empty buckets', async () => {
    const res = await get(`/admin/dashboard/timeseries?${RANGE}&bucket=hour`);
    expect(res.status).toBe(200);
    expect(res.body.points.map((p) => [p.t, p.requests, p.errors])).toEqual([
      ['2026-12-10T10:00:00.000Z', 100, 0],
      ['2026-12-10T11:00:00.000Z', 2, 2],
      ['2026-12-10T12:00:00.000Z', 3, 0],
    ]);
  });

  it('fills gaps with zeros at minute resolution', async () => {
    const { body } = await get(`/admin/dashboard/timeseries?from=${at(128).toISOString()}&to=${at(134).toISOString()}&bucket=minute&projectId=${beta.id}`);
    expect(body.points.map((p) => p.requests)).toEqual([0, 0, 1, 1, 1, 0]);
  });

  it('rejects ranges too long for the bucket size, and bad input', async () => {
    expect((await get('/admin/dashboard/timeseries?from=2026-01-01&to=2026-01-03&bucket=minute')).status).toBe(400);
    expect((await get('/admin/dashboard/timeseries?bucket=week')).status).toBe(400);
    expect((await get('/admin/dashboard/overview?projectId=nope')).status).toBe(400);
  });

  it('requires the admin token', async () => {
    expect((await request(app).get('/admin/dashboard/overview')).status).toBe(401);
  });
});

describe('truncate', () => {
  it('matches UTC bucket starts', () => {
    const d = new Date('2026-12-10T10:47:31.5Z');
    expect(truncate(d, 'minute').toISOString()).toBe('2026-12-10T10:47:00.000Z');
    expect(truncate(d, 'hour').toISOString()).toBe('2026-12-10T10:00:00.000Z');
    expect(truncate(d, 'day').toISOString()).toBe('2026-12-10T00:00:00.000Z');
  });
});
