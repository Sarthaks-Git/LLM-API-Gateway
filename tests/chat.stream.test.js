// Streaming tests use a real listening server + fetch, so we see exactly the
// bytes a client would see (supertest buffers responses).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createUsageRecorder } from '../src/services/usageRecorder.js';
import { parseSSE } from '../src/lib/sse.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;

function makeServer(mockOptions) {
  const recorder = createUsageRecorder({ model: UsageLog, flushIntervalMs: 60_000 });
  const app = createApp({ checks: {}, usageRecorder: recorder, providers: { mock: createMockProvider(mockOptions) } });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  return { app, recorder, server, base };
}

const ok = makeServer();
const midFail = makeServer({ failAfterChunks: 2 });
const slow = makeServer({ chunkDelayMs: 100 });
const servers = [ok, midFail, slow];

let key;
const longPrompt = 'one two three four five six seven eight nine ten';
const streamBody = (content = longPrompt) => ({ model: 'mock-1', stream: true, messages: [{ role: 'user', content }] });

function post(base, body, signal) {
  return fetch(`${base}/v1/chat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

async function readEvents(res) {
  const events = [];
  for await (const e of parseSSE(res.body)) events.push(e);
  return events;
}

async function loggedRows({ recorder }, n = 1) {
  await vi.waitFor(() => expect(recorder.size()).toBeGreaterThanOrEqual(n), { timeout: 3000 });
  await recorder.flush();
  return UsageLog.find().lean();
}

beforeAll(connectTestDb);
afterAll(async () => {
  for (const s of servers) {
    s.server.close();
    await s.recorder.stop();
  }
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  const admin = (m, url) => request(ok.app)[m](url).set('Authorization', `Bearer ${ADMIN}`);
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  ({ body: { key } } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
});

describe('POST /v1/chat with stream: true', () => {
  it('streams OpenAI-style chunks, then usage, then [DONE]', async () => {
    const res = await post(ok.base, streamBody('hello world'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(res.headers.get('cache-control')).toMatch(/no-cache/);
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const events = await readEvents(res);
    expect(events.at(-1).data).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e.data));
    expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '' });
    expect(chunks.every((c) => c.object === 'chat.completion.chunk' && c.id === chunks[0].id)).toBe(true);

    const text = chunks.map((c) => c.choices[0].delta.content ?? '').join('');
    expect(text).toBe('Mock reply to: hello world');

    const last = chunks.at(-1);
    expect(last.choices[0].finish_reason).toBe('stop');
    expect(last.usage.total_tokens).toBe(last.usage.prompt_tokens + last.usage.completion_tokens);

    const [row] = await loggedRows(ok);
    expect(row).toMatchObject({ status: 'success', stream: true, model: 'mock-1', completionTokens: last.usage.completion_tokens });
  });

  it('errors BEFORE the first byte are normal JSON errors with a real status', async () => {
    const res = await post(ok.base, { ...streamBody(), model: 'gemini-2.5-flash-lite' }); // not wired in this app
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('unknown_model');
  });

  it('errors AFTER streaming started arrive as an SSE error event (no [DONE])', async () => {
    const res = await post(midFail.base, streamBody());
    expect(res.status).toBe(200); // already committed when the failure happened
    const events = await readEvents(res);
    const err = events.at(-1);
    expect(err.event).toBe('error');
    expect(JSON.parse(err.data).error).toMatchObject({ code: 'provider_unavailable', requestId: expect.any(String) });
    expect(events.some((e) => e.data === '[DONE]')).toBe(false);

    const [row] = await loggedRows(midFail);
    expect(row).toMatchObject({ status: 'error', errorCode: 'provider_unavailable', stream: true, httpStatus: 200 });
    expect(row.completionTokens).toBeGreaterThan(0); // estimated from what was already streamed
  });

  it('a client disconnect stops the stream and is logged', async () => {
    const controller = new AbortController();
    const res = await post(slow.base, streamBody(), controller.signal);
    const reader = res.body.getReader();
    await reader.read(); // first bytes arrived
    controller.abort(); // user closed the tab

    const [row] = await loggedRows(slow);
    expect(row).toMatchObject({ status: 'error', errorCode: 'client_disconnected', stream: true });
  });
});
