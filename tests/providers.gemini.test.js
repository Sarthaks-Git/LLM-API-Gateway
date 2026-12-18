import { describe, it, expect, vi } from 'vitest';
import { createGeminiProvider, toGeminiBody, fromGeminiResponse } from '../src/providers/gemini.js';

const request = {
  model: 'gemini-2.5-flash-lite',
  messages: [
    { role: 'system', content: 'You are terse.' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello.' },
    { role: 'user', content: 'What is 2+2?' },
  ],
  maxTokens: 50,
  temperature: 0.2,
};

const okJson = {
  candidates: [{ content: { role: 'model', parts: [{ text: '4' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1, thoughtsTokenCount: 3, totalTokenCount: 16 },
};

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Gemini request/response mapping', () => {
  it('moves system messages to systemInstruction and renames assistant to model', () => {
    const body = toGeminiBody(request);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'You are terse.' }] });
    expect(body.contents.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    expect(body.generationConfig).toEqual({ maxOutputTokens: 50, temperature: 0.2 });
  });

  it('omits optional fields that were not given', () => {
    const body = toGeminiBody({ messages: [{ role: 'user', content: 'x' }] });
    expect(body).toEqual({ contents: [{ role: 'user', parts: [{ text: 'x' }] }] });
  });

  it('parses text, finish reason and usage (thinking tokens count as output)', () => {
    expect(fromGeminiResponse(okJson)).toEqual({
      content: '4',
      finishReason: 'stop',
      usage: { promptTokens: 12, completionTokens: 4 },
    });
    const long = { ...okJson, candidates: [{ ...okJson.candidates[0], finishReason: 'MAX_TOKENS' }] };
    expect(fromGeminiResponse(long).finishReason).toBe('length');
  });

  it('treats a blocked prompt as content_filter', () => {
    const out = fromGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 5 } });
    expect(out.finishReason).toBe('content_filter');
  });
});

describe('Gemini adapter', () => {
  it('calls the right URL with the key in a header, not the URL', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, okJson));
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl });
    const out = await gemini.chat(request, { apiKey: 'test-key' });

    expect(out.content).toBe('4');
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent');
    expect(url).not.toContain('test-key');
    expect(init.headers['x-goog-api-key']).toBe('test-key');
    expect(JSON.parse(init.body).contents).toHaveLength(3);
  });

  it('refuses to call without a key', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: vi.fn() });
    await expect(gemini.chat(request, {})).rejects.toMatchObject({ kind: 'not_configured' });
  });

  it.each([
    [400, 'bad_request'],
    [403, 'auth'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [503, 'unavailable'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => jsonResponse(status, { error: {} }) });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind, upstreamStatus: status });
  });

  it('times out slow responses', async () => {
    // A fetch that never answers until it is aborted, like a hung server.
    const hang = (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const gemini = createGeminiProvider({ timeoutMs: 20, fetchImpl: hang });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'timeout', retryable: true });
  });

  it('treats network errors as unavailable', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('treats invalid JSON as unavailable', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('<html>', { status: 200 }) });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
