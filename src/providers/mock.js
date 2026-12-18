// The mock provider: behaves like a real LLM provider without network or cost.
//
// Every adapter has the same shape (the "adapter pattern"):
//
//   chat(request, ctx) → Promise<{ content, finishReason, usage }>
//     request: { model, messages: [{ role, content }], maxTokens?, temperature? }
//     ctx:     { apiKey, signal }   signal aborts the call (timeout / client gone)
//     usage:   { promptTokens, completionTokens }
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
 */
export function createMockProvider({ latencyMs = 0, failWith } = {}) {
  return {
    name: 'mock',
    needsApiKey: false,

    async chat({ messages, maxTokens }, { signal } = {}) {
      if (latencyMs) {
        try {
          await sleep(latencyMs, signal);
        } catch {
          throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
        }
      }
      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });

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
    },
  };
}
