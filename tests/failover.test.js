import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { createOpenAICompatibleProvider } from '../src/providers/openaiCompatible.js';
import { ProviderError } from '../src/providers/errors.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { parseSSE } from '../src/lib/sse.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const fast = { retries: 1, retryBaseMs: 1, failureThreshold: 3, cooldownMs: 60_000 };

/** A scriptable fake provider: `behaviour(n)` decides call n's outcome. */
function fakeProvider(name, behaviour) {
  const mock = createMockProvider({ name });
  const calls = { chat: 0, stream: 0 };
  return {
    calls,
    name,
    needsApiKey: false,
    async chat(req, ctx) {
      const err = behaviour(calls.chat++);
      if (err) throw new ProviderError(err, `${name} ${err}`, { provider: name });
      return mock.chat(req, ctx);
    },
    async *stream(req, ctx) {
      const err = behaviour(calls.stream++);
      if (err) throw new ProviderError(err, `${name} ${err}`, { provider: name });
      yield* mock.stream(req, ctx);
    },
  };
}

function appWith(providers, resilience = fast) {
  return createApp({ checks: {}, providers, resilience });
}

let key;
const bootstrap = appWith({ mock: createMockProvider() });
const admin = (m, url) => request(bootstrap)[m](url).set('Authorization', `Bearer ${ADMIN}`);
const chat = (app, body = {}) =>
  request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`).send({ model: 'mock-1', messages: [{ role: 'user', content: 'hi' }], ...body });

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  ({ body: { key } } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' }));
});

describe('retries', () => {
  it('a transient failure is retried on the same provider', async () => {
    const primary = fakeProvider('mock', (n) => (n === 0 ? 'unavailable' : null));
    const backup = fakeProvider('mock-backup', () => null);
    const res = await chat(appWith({ mock: primary, 'mock-backup': backup }));
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-1');
    expect(primary.calls.chat).toBe(2);
    expect(backup.calls.chat).toBe(0);
  });
});

describe('failover', () => {
  it('when the primary keeps failing, the fallback model answers', async () => {
    const primary = fakeProvider('mock', () => 'unavailable');
    const backup = fakeProvider('mock-backup', () => null);
    const res = await chat(appWith({ mock: primary, 'mock-backup': backup }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ model: 'mock-2', provider: 'mock-backup' });
    expect(res.headers['x-gateway-fallback-from']).toBe('mock-1');
    expect(primary.calls.chat).toBe(2); // 1 try + 1 retry, then fail over
  });

  it('records the model that answered and the one it replaced in the usage log', async () => {
    const app = appWith({ mock: fakeProvider('mock', () => 'unavailable'), 'mock-backup': fakeProvider('mock-backup', () => null) });
    await chat(app);
    await new Promise((r) => setTimeout(r, 20)); // 'close' fires after the response
    await app.locals.usageRecorder.flush();
    const log = await UsageLog.findOne().lean();
    expect(log).toMatchObject({ model: 'mock-2', provider: 'mock-backup', fallbackFrom: 'mock-1', status: 'success' });
  });

  it('does NOT fail over when the request itself is bad', async () => {
    const primary = fakeProvider('mock', () => 'bad_request');
    const backup = fakeProvider('mock-backup', () => null);
    const res = await chat(appWith({ mock: primary, 'mock-backup': backup }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('provider_rejected_request');
    expect(primary.calls.chat).toBe(1); // no retry either
    expect(backup.calls.chat).toBe(0);
  });

  it('when every candidate fails, the client gets the last error', async () => {
    const res = await chat(appWith({ mock: fakeProvider('mock', () => 'timeout'), 'mock-backup': fakeProvider('mock-backup', () => 'timeout') }));
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('provider_timeout');
  });

  it('fails over from Gemini to Groq (real adapters, fake HTTP)', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'gemini-key-123456' });
    await admin('put', '/admin/providers/groq/key').send({ apiKey: 'gsk_groq-key-123456' });
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('{}', { status: 503 }) });
    const groqFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'from groq' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }), { status: 200 }));
    const groq = createOpenAICompatibleProvider({ name: 'groq', baseUrl: 'https://groq.test/v1', timeoutMs: 1000, fetchImpl: groqFetch });

    const res = await chat(appWith({ mock: createMockProvider(), gemini, groq }), { model: 'gemini-2.5-flash-lite' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ model: 'llama-3.1-8b-instant', provider: 'groq', choices: [{ message: { content: 'from groq' } }] });
    expect(JSON.parse(groqFetch.mock.calls[0][1].body).model).toBe('llama-3.1-8b-instant');
  });

  it('skips fallbacks whose provider has no key', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'gemini-key-123456' });
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('{}', { status: 503 }) });
    const groqFetch = vi.fn();
    const groq = createOpenAICompatibleProvider({ name: 'groq', baseUrl: 'https://groq.test/v1', timeoutMs: 1000, fetchImpl: groqFetch });
    const res = await chat(appWith({ mock: createMockProvider(), gemini, groq }), { model: 'gemini-2.5-flash-lite' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('provider_not_configured');
    expect(groqFetch).not.toHaveBeenCalled();
  });

  it('streams fail over too, as long as nothing was sent yet', async () => {
    const app = appWith({ mock: fakeProvider('mock', () => 'unavailable'), 'mock-backup': fakeProvider('mock-backup', () => null) });
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mock-1', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-gateway-fallback-from')).toBe('mock-1');
      const events = [];
      for await (const e of parseSSE(res.body)) events.push(e);
      expect(JSON.parse(events[0].data).model).toBe('mock-2');
      expect(events.at(-1).data).toBe('[DONE]');
    } finally {
      server.close();
    }
  });
});

describe('circuit breaker in the request path', () => {
  it('opens after repeated failures, then skips the provider without calling it', async () => {
    const primary = fakeProvider('mock', () => 'unavailable');
    const backup = fakeProvider('mock-backup', () => null);
    const app = appWith({ mock: primary, 'mock-backup': backup }, { ...fast, retries: 0, failureThreshold: 2 });

    await chat(app);
    await chat(app);
    expect(primary.calls.chat).toBe(2); // two failures → circuit opens

    const res = await chat(app);
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-2');
    expect(primary.calls.chat).toBe(2); // not called again: fail fast

    const health = await request(app).get('/admin/providers/health').set('Authorization', `Bearer ${ADMIN}`);
    expect(health.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'mock', state: 'open' }),
        expect.objectContaining({ provider: 'mock-backup', state: 'closed' }),
      ]),
    );
  });

  it('with no fallback left, an open circuit answers 503 provider_circuit_open', async () => {
    const primary = fakeProvider('mock', () => 'unavailable');
    const app = appWith({ mock: primary }, { ...fast, retries: 0, failureThreshold: 1 });
    await chat(app);
    const res = await chat(app);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('provider_circuit_open');
    expect(primary.calls.chat).toBe(1);
  });
});
