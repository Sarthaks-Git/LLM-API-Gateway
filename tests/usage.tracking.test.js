import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { createUsageRecorder } from '../src/services/usageRecorder.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const recorder = createUsageRecorder({ model: UsageLog, flushIntervalMs: 60_000 });

const geminiFetch = async () =>
  new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 },
  }), { status: 200 });

const app = createApp({
  checks: {},
  usageRecorder: recorder,
  providers: { mock: createMockProvider(), gemini: createGeminiProvider({ timeoutMs: 1000, fetchImpl: geminiFetch }) },
});
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);

let project, key;
const chat = (body, k = key.key) => request(app).post('/v1/chat').set('Authorization', `Bearer ${k}`).send(body);

/** Wait until n rows were queued (the 'close' event can fire just after the client gets the response), then write them. */
async function flushed(n) {
  await vi.waitFor(() => expect(recorder.size()).toBeGreaterThanOrEqual(n));
  await recorder.flush();
  return UsageLog.find().sort({ createdAt: 1 }).lean();
}

beforeAll(connectTestDb);
afterAll(async () => { await recorder.stop(); await disconnectTestDb(); });
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
  ({ body: project } = await admin('post', '/admin/projects').send({ name: 'bot' }));
  ({ body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
});

describe('usage tracking on /v1/chat', () => {
  it('logs a successful mock call with tokens and zero cost', async () => {
    const res = await chat({ model: 'mock-1', messages: [{ role: 'user', content: 'hello' }] });
    expect(res.status).toBe(200);
    const [row] = await flushed(1);
    expect(row).toMatchObject({
      requestId: res.headers['x-request-id'],
      model: 'mock-1',
      provider: 'mock',
      status: 'success',
      httpStatus: 200,
      promptTokens: res.body.usage.prompt_tokens,
      completionTokens: res.body.usage.completion_tokens,
      totalTokens: res.body.usage.total_tokens,
      costNanoUsd: 0,
      stream: false,
    });
    expect(String(row.projectId)).toBe(project.id);
    expect(String(row.keyId)).toBe(key.id);
    expect(row.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('prices a Gemini call from the catalog and returns the cost header', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'stored-gemini-key-123' });
    const res = await chat({ model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(200);
    // 1000 in × $0.10/1M + 500 out × $0.40/1M = $0.0001 + $0.0002 = $0.0003
    expect(res.headers['x-gateway-cost-usd']).toBe('0.000300000');
    const [row] = await flushed(1);
    expect(row.costNanoUsd).toBe(300_000);
  });

  it('logs failures too: validation errors and provider errors', async () => {
    await chat({ model: 'mock-1', messages: [] }); // 400 validation_error
    await chat({ model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'x' }] }); // 503 no key
    const rows = await flushed(2);
    expect(rows.map((r) => [r.status, r.httpStatus, r.errorCode])).toEqual([
      ['error', 400, 'validation_error'],
      ['error', 503, 'provider_not_configured'],
    ]);
    expect(rows[1].provider).toBe('gemini'); // resolved before failing
    expect(rows[1].costNanoUsd).toBe(0);
  });

  it('does not log unauthenticated requests (no project to bill)', async () => {
    await request(app).post('/v1/chat').send({ model: 'mock-1' });
    await new Promise((r) => setTimeout(r, 50));
    expect(recorder.size()).toBe(0);
  });
});
