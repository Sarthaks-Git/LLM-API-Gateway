import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ApiKey } from '../src/models/ApiKey.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;

// A fake Gemini HTTP API, so these tests never touch the network.
const geminiFetch = vi.fn(async () =>
  new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Paris' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 1 },
    }),
    { status: 200 },
  ),
);

const app = createApp({
  checks: {},
  providers: {
    mock: createMockProvider(),
    gemini: createGeminiProvider({ timeoutMs: 1000, fetchImpl: geminiFetch }),
  },
});

const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);
const chat = (key, body) => request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`).send(body);
const hello = { model: 'mock-1', messages: [{ role: 'user', content: 'hello' }] };

let key;
beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
  geminiFetch.mockClear();
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  ({ body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
});

describe('POST /v1/chat', () => {
  it('returns an OpenAI-style chat completion from the mock provider', async () => {
    const res = await chat(key.key, hello);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      object: 'chat.completion',
      model: 'mock-1',
      provider: 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Mock reply to: hello' }, finish_reason: 'stop' }],
    });
    expect(res.body.id).toMatch(/^chatcmpl-[0-9a-f]{32}$/);
    const u = res.body.usage;
    expect(u.total_tokens).toBe(u.prompt_tokens + u.completion_tokens);
    expect(res.headers['x-gateway-provider']).toBe('mock');
    expect(res.headers['x-gateway-latency-ms']).toMatch(/^\d+$/);
  });

  it('routes Gemini models through the Gemini adapter with the stored key', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'stored-gemini-key-123' });
    const res = await chat(key.key, { model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'Capital of France?' }], max_tokens: 20 });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('Paris');
    expect(res.body.usage).toEqual({ prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 });
    const [url, init] = geminiFetch.mock.calls[0];
    expect(url).toContain('/models/gemini-2.5-flash-lite:generateContent');
    expect(init.headers['x-goog-api-key']).toBe('stored-gemini-key-123');
  });

  it('503 provider_not_configured when the provider has no key', async () => {
    const res = await chat(key.key, { ...hello, model: 'gemini-2.5-flash-lite' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('provider_not_configured');
    expect(geminiFetch).not.toHaveBeenCalled();
  });

  it('400 unknown_model for models not in the catalog or not wired up', async () => {
    for (const model of ['gpt-9', 'gpt-oss-20b' /* groq: not wired until M7 */]) {
      const res = await chat(key.key, { ...hello, model });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('unknown_model');
    }
  });

  it.each([
    ['no messages', { model: 'mock-1', messages: [] }],
    ['no user message', { model: 'mock-1', messages: [{ role: 'system', content: 'x' }] }],
    ['bad role', { model: 'mock-1', messages: [{ role: 'tool', content: 'x' }] }],
    ['temperature too high', { ...hello, temperature: 5 }],
    ['max_tokens not an integer', { ...hello, max_tokens: 1.5 }],
    ['missing model', { messages: hello.messages }],
  ])('400 validation_error: %s', async (_, body) => {
    const res = await chat(key.key, body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('400 streaming_not_supported for stream: true (until M4)', async () => {
    const res = await chat(key.key, { ...hello, stream: true });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('streaming_not_supported');
  });

  it('401 without a key, 403 for a key without the chat scope', async () => {
    expect((await request(app).post('/v1/chat').send(hello)).status).toBe(401);
    await ApiKey.updateOne({ _id: key.id }, { scopes: [] });
    const res = await chat(key.key, hello);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('insufficient_scope');
  });

  it('turns provider failures into clean gateway errors', async () => {
    const failing = createApp({ checks: {}, providers: { mock: createMockProvider({ failWith: 'rate_limited' }) } });
    const res = await request(failing).post('/v1/chat').set('Authorization', `Bearer ${key.key}`).send(hello);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ code: 'provider_rate_limited', details: { provider: 'mock' } });
    expect(res.body.error.requestId).toBeTruthy();
  });
});

describe('GET /v1/models', () => {
  it('lists only models whose provider is wired up', async () => {
    const res = await request(app).get('/v1/models').set('Authorization', `Bearer ${key.key}`);
    expect(res.status).toBe(200);
    const ids = res.body.data.map((m) => m.id);
    expect(ids).toContain('mock-1');
    expect(ids).toContain('gemini-2.5-flash-lite');
    expect(ids).not.toContain('gpt-oss-20b');
  });
});
