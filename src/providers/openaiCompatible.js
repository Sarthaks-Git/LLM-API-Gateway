// Adapter for any provider that speaks the OpenAI Chat Completions API
// (Groq, and many others: Together, Fireworks, OpenRouter, vLLM, Ollama...).
//
//   POST {baseUrl}/chat/completions   Authorization: Bearer <key>
//
// Because our own API is OpenAI-shaped, this adapter is mostly pass-through:
// the work is in error mapping, timeouts and reading the stream.
import { ProviderError, kindFromStatus } from './errors.js';
import { parseSSE } from '../lib/sse.js';

const FINISH = { stop: 'stop', length: 'length', content_filter: 'content_filter' };

export function toOpenAIBody({ model, messages, maxTokens, temperature }, { stream = false } = {}) {
  const body = { model, messages: messages.map(({ role, content }) => ({ role, content })) };
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  if (temperature !== undefined) body.temperature = temperature;
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true }; // ask for a final usage chunk
  }
  return body;
}

function usageOf(u) {
  return { promptTokens: u?.prompt_tokens ?? 0, completionTokens: u?.completion_tokens ?? 0 };
}

export function fromOpenAIResponse(json, provider) {
  const choice = json?.choices?.[0];
  if (!choice) throw new ProviderError('unavailable', `${provider} returned no choices`, { provider });
  return {
    content: choice.message?.content ?? '',
    finishReason: FINISH[choice.finish_reason] ?? 'other',
    usage: usageOf(json.usage),
  };
}

/**
 * @param {object} opts
 * @param {string} opts.name       provider name, e.g. 'groq'
 * @param {string} opts.baseUrl    e.g. https://api.groq.com/openai/v1
 * @param {number} opts.timeoutMs
 * @param {typeof fetch} [opts.fetchImpl]
 */
export function createOpenAICompatibleProvider({ name, baseUrl, timeoutMs, fetchImpl = fetch }) {
  const err = (kind, message, extra) => new ProviderError(kind, message, { provider: name, ...extra });

  async function httpError(res) {
    const text = await res.text().catch(() => '');
    // Groq uses 498 for "capacity exceeded": a temporary condition.
    const kind = res.status === 498 ? 'unavailable' : kindFromStatus(res.status);
    return err(kind, `${name} HTTP ${res.status}: ${text.slice(0, 200)}`, { upstreamStatus: res.status });
  }

  function post(apiKey, body, signal) {
    return fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
  }

  return {
    name,
    needsApiKey: true,

    async chat(request, { apiKey, signal } = {}) {
      if (!apiKey) throw err('not_configured', `No ${name} API key`);
      const timeout = AbortSignal.timeout(timeoutMs);
      let res;
      try {
        res = await post(apiKey, toOpenAIBody(request), signal ? AbortSignal.any([signal, timeout]) : timeout);
      } catch (e) {
        throw err(timeout.aborted ? 'timeout' : 'unavailable', `${name} request failed: ${e?.name}`);
      }
      if (!res.ok) throw await httpError(res);
      let json;
      try {
        json = await res.json();
      } catch {
        throw err('unavailable', `${name} returned invalid JSON`);
      }
      return fromOpenAIResponse(json, name);
    },

    // Same idle-timeout design as the Gemini adapter (see gemini.js).
    async *stream(request, { apiKey, signal } = {}) {
      if (!apiKey) throw err('not_configured', `No ${name} API key`);
      const controller = new AbortController();
      let timedOut = false;
      let timer;
      const resetIdleTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      };
      const onCallerAbort = () => controller.abort();
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      const fail = (e) => (e instanceof ProviderError ? e : err(timedOut ? 'timeout' : 'unavailable', `${name} stream failed: ${e?.name}`));

      resetIdleTimer();
      try {
        let res;
        try {
          res = await post(apiKey, toOpenAIBody(request, { stream: true }), controller.signal);
        } catch (e) {
          throw fail(e);
        }
        if (!res.ok) throw await httpError(res);

        let finishReason = null;
        let usage = { promptTokens: 0, completionTokens: 0 };
        try {
          for await (const { data } of parseSSE(res.body)) {
            resetIdleTimer();
            if (data === '[DONE]') break;
            let json;
            try {
              json = JSON.parse(data);
            } catch {
              throw err('unavailable', `${name} sent an invalid stream chunk`);
            }
            // Usage arrives in a final chunk (`usage`), or in Groq's `x_groq.usage`.
            const u = json.usage ?? json.x_groq?.usage;
            if (u) usage = usageOf(u);
            const choice = json.choices?.[0];
            if (choice?.finish_reason) finishReason = FINISH[choice.finish_reason] ?? 'other';
            const text = choice?.delta?.content;
            if (text) yield { type: 'delta', content: text };
          }
        } catch (e) {
          throw fail(e);
        }
        yield { type: 'done', finishReason: finishReason ?? 'stop', usage };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onCallerAbort);
        controller.abort();
      }
    },
  };
}

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
