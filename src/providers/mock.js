// The mock provider: behaves like a real LLM provider without network or cost.
//
// Every adapter has the same shape (the "adapter pattern"):
//
//   chat(request, ctx) → Promise<{ content, finishReason, usage }>
//     request: { model, messages: [{ role, content }], maxTokens?, temperature? }
//     ctx:     { apiKey, signal }   signal aborts the call (timeout / client gone)
//     usage:   { promptTokens, completionTokens }
//
//   stream(request, ctx) → async iterable of events (M4):
//     { type: 'delta', content }                         zero or more times
//     { type: 'done', finishReason, usage }               exactly once, last
//   Errors are thrown as ProviderError, before the first event or mid-stream.
//
// Routes only ever call chat(); they don't know or care which provider runs it.
import { ProviderError } from './errors.js';

/** Rough token estimate: ~4 characters per token for English text. */
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

/**
 * @param {object} [opts]
 * @param {number} [opts.latencyMs]  pretend the model takes this long
 * @param {string} [opts.failWith]   always throw a ProviderError of this kind (for tests)
 * @param {number} [opts.chunkDelayMs]     pause between streamed chunks
 * @param {number} [opts.failAfterChunks]  stream: throw 'unavailable' after this many chunks (mid-stream failure)
 */
export function createMockProvider({ latencyMs = 0, failWith, chunkDelayMs = 0, failAfterChunks } = {}) {
  function reply(messages, maxTokens) {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    let content = `Mock reply to: ${lastUser?.content ?? ''}`;
    let finishReason = 'stop';
    // Respect max_tokens like a real model: cut the answer off and say so.
    if (maxTokens && estimateTokens(content) > maxTokens) {
      content = content.slice(0, maxTokens * 4);
      finishReason = 'length';
    }
    const promptTokens = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    return { content, finishReason, usage: { promptTokens, completionTokens: estimateTokens(content) } };
  }

  async function wait(ms, signal) {
    try {
      await sleep(ms, signal);
    } catch {
      throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
    }
  }

  return {
    name: 'mock',
    needsApiKey: false,

    async chat({ messages, maxTokens }, { signal } = {}) {
      if (latencyMs) await wait(latencyMs, signal);
      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });
      return reply(messages, maxTokens);
    },

    // Streams the same reply word by word (like a real model emitting tokens).
    async *stream({ messages, maxTokens }, { signal } = {}) {
      if (latencyMs) await wait(latencyMs, signal);
      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });
      const { content, finishReason, usage } = reply(messages, maxTokens);
      const pieces = content.match(/\S+\s*/g) ?? [];
      for (let i = 0; i < pieces.length; i++) {
        if (failAfterChunks !== undefined && i === failAfterChunks) {
          throw new ProviderError('unavailable', 'mock mid-stream failure', { provider: 'mock' });
        }
        if (chunkDelayMs) await wait(chunkDelayMs, signal);
        if (signal?.aborted) throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
        yield { type: 'delta', content: pieces[i] };
      }
      yield { type: 'done', finishReason, usage };
    },
  };
}
