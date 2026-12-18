import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { createUsageRecorder } from '../src/services/usageRecorder.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const recorder = createUsageRecorder({ model: UsageLog, flushIntervalMs: 60_000 });
const app = createApp({ checks: {}, usageRecorder: recorder });
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);

let project, other, key;
const DAY = 24 * 60 * 60 * 1000;

function row(projectId, overrides = {}) {
  return {
    projectId,
    keyId: new mongoose.Types.ObjectId(),
    requestId: 'r',
    model: 'gemini-2.5-flash-lite',
    provider: 'gemini',
    status: 'success',
    httpStatus: 200,
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    costNanoUsd: 30_000,
    latencyMs: 200,
    createdAt: new Date(),
    ...overrides,
  };
}

beforeAll(connectTestDb);
afterAll(async () => { await recorder.stop(); await disconnectTestDb(); });
beforeEach(async () => {
  await clearTestDb();
  ({ body: project } = await admin('post', '/admin/projects').send({ name: 'bot' }));
  ({ body: other } = await admin('post', '/admin/projects').send({ name: 'other' }));
  ({ body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
  await UsageLog.insertMany([
    row(project.id),
    row(project.id, { latencyMs: 400 }),
    row(project.id, { status: 'error', httpStatus: 504, errorCode: 'provider_timeout', promptTokens: 0, completionTokens: 0, totalTokens: 0, costNanoUsd: 0, latencyMs: 0 }),
    row(project.id, { model: 'mock-1', provider: 'mock', costNanoUsd: 0, latencyMs: 0 }),
    row(project.id, { createdAt: new Date(Date.now() - 40 * DAY) }), // outside the default 30-day window
    row(other.id, { costNanoUsd: 999_999 }), // another project: must never be counted
  ]);
});

describe('GET /admin/projects/:id/usage', () => {
  it('aggregates totals and per-model numbers for the last 30 days', async () => {
    const res = await admin('get', `/admin/projects/${project.id}/usage`);
    expect(res.status).toBe(200);
    expect(res.body.totals).toEqual({
      requests: 4,
      errors: 1,
      promptTokens: 300,
      completionTokens: 150,
      totalTokens: 450,
      costUsd: 0.00006,
      avgLatencyMs: 150,
    });
    expect(res.body.byModel.map((m) => [m.model, m.requests, m.costUsd])).toEqual([
      ['gemini-2.5-flash-lite', 3, 0.00006],
      ['mock-1', 1, 0],
    ]);
  });

  it('respects from/to', async () => {
    const from = new Date(Date.now() - 50 * DAY).toISOString();
    const to = new Date(Date.now() - 35 * DAY).toISOString();
    const res = await admin('get', `/admin/projects/${project.id}/usage?from=${from}&to=${to}`);
    expect(res.body.totals.requests).toBe(1);
  });

  it('validates the range and the project', async () => {
    expect((await admin('get', `/admin/projects/${project.id}/usage?from=2026-12-10&to=2026-12-01`)).status).toBe(400);
    expect((await admin('get', `/admin/projects/${project.id}/usage?from=2020-01-01&to=2026-01-01`)).status).toBe(400);
    expect((await admin('get', `/admin/projects/${project.id}/usage?from=banana`)).status).toBe(400);
    expect((await admin('get', `/admin/projects/${new mongoose.Types.ObjectId()}/usage`)).status).toBe(404);
  });
});

describe('GET /admin/projects/:id/usage/logs', () => {
  it('lists recent rows newest first, filterable by status', async () => {
    const all = await admin('get', `/admin/projects/${project.id}/usage/logs?limit=2`);
    expect(all.body.data).toHaveLength(2);
    const errors = await admin('get', `/admin/projects/${project.id}/usage/logs?status=error`);
    expect(errors.body.data).toHaveLength(1);
    expect(errors.body.data[0]).toMatchObject({ errorCode: 'provider_timeout', costUsd: 0, projectId: project.id });
    expect(errors.body.data[0].costNanoUsd).toBeUndefined();
  });
});

describe('GET /v1/usage', () => {
  it("shows a client only its own project's usage", async () => {
    const res = await request(app).get('/v1/usage').set('Authorization', `Bearer ${key.key}`);
    expect(res.status).toBe(200);
    expect(res.body.projectId).toBe(project.id);
    expect(res.body.totals.requests).toBe(4); // not other's 999_999 row
  });
});
