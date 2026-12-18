import { describe, it, expect } from 'vitest';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';

const request = { model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'hi there' }] };

async function collect(iterable) {
  const out = [];
  for await (const e of iterable) out.push(e);
  return out;
}

/** A fake streaming HTTP response made of SSE text chunks, optionally with pauses. */
function sseResponse(parts, { delayMs = 0, status = 200 } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for (const p of parts) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        controller.enqueue(enc.encode(p));
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

const chunk = (obj) => `data: ${JSON.stringify(obj)}\r\n\r\n`;

describe('mock stream', () => {
  it('yields deltas that add up to the chat() answer, then done with usage', async () => {
    const mock = createMockProvider();
    const events = await collect(mock.stream(request));
    const done = events.at(-1);
    expect(done.type).toBe('done');
    const text = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    const full = await mock.chat(request);
    expect(text).toBe(full.content);
    expect(done.usage).toEqual(full.usage);
    expect(events.filter((e) => e.type === 'delta').length).toBeGreaterThan(1);
  });

  it('can fail mid-stream', async () => {
    const events = [];
    await expect(async () => {
      for await (const e of createMockProvider({ failAfterChunks: 2 }).stream(request)) events.push(e);
    }).rejects.toMatchObject({ kind: 'unavailable' });
    expect(events).toHaveLength(2);
  });
});

describe('Gemini stream', () => {
  it('calls streamGenerateContent?alt=sse and maps chunks to deltas + done', async () => {
    let calledUrl;
    const fetchImpl = async (url) => {
      calledUrl = url;
      return sseResponse([
        chunk({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] }),
        chunk({ candidates: [{ content: { parts: [{ thought: true, text: 'thinking...' }, { text: 'lo' }] } }] }),
        chunk({
          candidates: [{ content: { parts: [{ text: '!' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, thoughtsTokenCount: 4 },
        }),
      ]);
    };
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl });
    const events = await collect(gemini.stream(request, { apiKey: 'k' }));
    expect(calledUrl).toMatch(/:streamGenerateContent\?alt=sse$/);
    expect(events).toEqual([
      { type: 'delta', content: 'Hel' },
      { type: 'delta', content: 'lo' }, // the thought part is hidden
      { type: 'delta', content: '!' },
      { type: 'done', finishReason: 'stop', usage: { promptTokens: 3, completionTokens: 6 } },
    ]);
  });

  it('maps HTTP errors before streaming starts', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('{}', { status: 429 }) });
    await expect(collect(gemini.stream(request, { apiKey: 'k' }))).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  it('idle timeout: aborts when the stream stalls', async () => {
    // Sends one chunk, then nothing (until aborted).
    const fetchImpl = async (url, { signal }) => {
      const enc = new TextEncoder();
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(chunk({ candidates: [{ content: { parts: [{ text: 'a' }] } }] })));
          signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(body, { status: 200 });
    };
    const gemini = createGeminiProvider({ timeoutMs: 50, fetchImpl });
    const events = [];
    await expect(async () => {
      for await (const e of gemini.stream(request, { apiKey: 'k' })) events.push(e);
    }).rejects.toMatchObject({ kind: 'timeout' });
    expect(events).toEqual([{ type: 'delta', content: 'a' }]);
  });

  it('a slow but steady stream does NOT time out (idle timer resets per chunk)', async () => {
    const parts = Array.from({ length: 5 }, (_, i) => chunk({ candidates: [{ content: { parts: [{ text: String(i) }] } }] }));
    const gemini = createGeminiProvider({ timeoutMs: 80, fetchImpl: async () => sseResponse(parts, { delayMs: 30 }) });
    const events = await collect(gemini.stream(request, { apiKey: 'k' })); // 150 ms total > 80 ms timeout
    expect(events.filter((e) => e.type === 'delta').map((e) => e.content).join('')).toBe('01234');
  });

  it('invalid JSON in a chunk → unavailable', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => sseResponse(['data: {oops\n\n']) });
    await expect(collect(gemini.stream(request, { apiKey: 'k' }))).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('stopping early aborts the upstream request', async () => {
    let upstreamSignal;
    const fetchImpl = async (url, { signal }) => {
      upstreamSignal = signal;
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: 'a' }] } }] }), chunk({ candidates: [{ content: { parts: [{ text: 'b' }] } }] })]);
    };
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl });
    for await (const e of gemini.stream(request, { apiKey: 'k' })) {
      if (e.type === 'delta') break; // consumer leaves (e.g. client disconnected)
    }
    expect(upstreamSignal.aborted).toBe(true);
  });
});
