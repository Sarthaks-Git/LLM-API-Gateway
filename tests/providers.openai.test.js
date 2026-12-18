import { describe, it, expect, vi } from 'vitest';
import { createOpenAICompatibleProvider, toOpenAIBody, GROQ_BASE_URL } from '../src/providers/openaiCompatible.js';

const request = { model: 'openai/gpt-oss-20b', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }], maxTokens: 20, temperature: 0.5 };
const json = (status, body) => new Response(JSON.stringify(body), { status });
const groq = (fetchImpl, timeoutMs = 1000) => createOpenAICompatibleProvider({ name: 'groq', baseUrl: GROQ_BASE_URL, timeoutMs, fetchImpl });

function sse(parts) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } }), { status: 200 });
}

describe('OpenAI-compatible adapter (Groq)', () => {
  it('builds the OpenAI request body', () => {
    expect(toOpenAIBody(request)).toEqual({ model: 'openai/gpt-oss-20b', messages: request.messages, max_tokens: 20, temperature: 0.5 });
    expect(toOpenAIBody(request, { stream: true })).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('chat: posts to /chat/completions with a Bearer key and maps the answer', async () => {
    const fetchImpl = vi.fn(async () => json(200, {
      choices: [{ message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    }));
    const out = await groq(fetchImpl).chat(request, { apiKey: 'gsk_test' });
    expect(out).toEqual({ content: 'Hello!', finishReason: 'stop', usage: { promptTokens: 7, completionTokens: 3 } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(init.headers.authorization).toBe('Bearer gsk_test');
  });

  it.each([[401, 'auth'], [429, 'rate_limited'], [498, 'unavailable'], [503, 'unavailable'], [400, 'bad_request']])(
    'maps HTTP %i to %s', async (status, kind) => {
      await expect(groq(async () => json(status, {})).chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind, provider: 'groq' });
    },
  );

  it('requires a key and times out', async () => {
    await expect(groq(vi.fn()).chat(request, {})).rejects.toMatchObject({ kind: 'not_configured' });
    const hang = (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
    await expect(groq(hang, 20).chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('stream: yields deltas, reads usage from the final chunk, stops at [DONE]', async () => {
    const chunk = (o) => `data: ${JSON.stringify(o)}\n\n`;
    const fetchImpl = async () => sse([
      chunk({ choices: [{ delta: { role: 'assistant' } }] }),
      chunk({ choices: [{ delta: { content: 'Hel' } }] }),
      chunk({ choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] }),
      chunk({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
      'data: [DONE]\n\n',
    ]);
    const events = [];
    for await (const e of groq(fetchImpl).stream(request, { apiKey: 'k' })) events.push(e);
    expect(events).toEqual([
      { type: 'delta', content: 'Hel' },
      { type: 'delta', content: 'lo' },
      { type: 'done', finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 2 } },
    ]);
  });

  it('stream: also understands Groq x_groq.usage', async () => {
    const fetchImpl = async () => sse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }], x_groq: { usage: { prompt_tokens: 1, completion_tokens: 1 } } })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    const events = [];
    for await (const e of groq(fetchImpl).stream(request, { apiKey: 'k' })) events.push(e);
    expect(events.at(-1).usage).toEqual({ promptTokens: 1, completionTokens: 1 });
  });
});
