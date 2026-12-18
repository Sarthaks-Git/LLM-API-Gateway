// Google Gemini adapter: translates our OpenAI-style request into Gemini's
// generateContent format, and Gemini's response/errors back into ours.
//
//   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
//   header x-goog-api-key: <key>   (header, not ?key=..., so the key never lands in URL logs)
//
// We call the REST API with Node's built-in fetch instead of Google's SDK:
// fewer dependencies, and every byte on the wire is visible in this file.
import { ProviderError, kindFromStatus } from './errors.js';

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

// Gemini's finish reasons → OpenAI-style ones.
const FINISH = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter', PROHIBITED_CONTENT: 'content_filter', BLOCKLIST: 'content_filter', SPII: 'content_filter' };

/**
 * OpenAI-style messages → Gemini body.
 * - "system" messages become systemInstruction (Gemini keeps them separate).
 * - "assistant" is called "model" in Gemini.
 */
export function toGeminiBody({ messages, maxTokens, temperature }) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));

  const body = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const generationConfig = {};
  if (maxTokens !== undefined) generationConfig.maxOutputTokens = maxTokens;
  if (temperature !== undefined) generationConfig.temperature = temperature;
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  return body;
}

/** Gemini response JSON → our result shape. */
export function fromGeminiResponse(json) {
  const candidate = json?.candidates?.[0];
  if (!candidate) {
    // No candidates usually means the PROMPT itself was blocked by safety filters.
    if (json?.promptFeedback?.blockReason) {
      return { content: '', finishReason: 'content_filter', usage: usageOf(json) };
    }
    throw new ProviderError('unavailable', 'Gemini returned no candidates', { provider: 'gemini' });
  }
  const content = (candidate.content?.parts ?? []).map((p) => p.text ?? '').join('');
  return { content, finishReason: FINISH[candidate.finishReason] ?? 'other', usage: usageOf(json) };
}

function usageOf(json) {
  const u = json?.usageMetadata ?? {};
  // "Thinking" models spend hidden reasoning tokens. They're billed as output,
  // so we count them as completion tokens to keep cost numbers honest.
  return {
    promptTokens: u.promptTokenCount ?? 0,
    completionTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
  };
}

/**
 * @param {object} opts
 * @param {number} opts.timeoutMs
 * @param {typeof fetch} [opts.fetchImpl]  injected in tests so no real network is used
 * @param {string} [opts.baseUrl]
 */
export function createGeminiProvider({ timeoutMs, fetchImpl = fetch, baseUrl = BASE_URL }) {
  return {
    name: 'gemini',
    needsApiKey: true,

    async chat(request, { apiKey, signal } = {}) {
      if (!apiKey) throw new ProviderError('not_configured', 'No Gemini API key', { provider: 'gemini' });

      // Abort on EITHER our timeout OR the caller's signal (e.g. client disconnected).
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

      let res;
      try {
        res = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(request.model)}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(toGeminiBody(request)),
          signal: combined,
        });
      } catch (err) {
        const kind = err?.name === 'TimeoutError' || timeout.aborted ? 'timeout' : 'unavailable';
        throw new ProviderError(kind, `Gemini request failed: ${err?.name}`, { provider: 'gemini' });
      }

      if (!res.ok) {
        // Read the body for our logs, but never pass it to the client.
        const text = await res.text().catch(() => '');
        throw new ProviderError(kindFromStatus(res.status), `Gemini HTTP ${res.status}: ${text.slice(0, 200)}`, {
          provider: 'gemini',
          upstreamStatus: res.status,
        });
      }

      let json;
      try {
        json = await res.json();
      } catch {
        throw new ProviderError('unavailable', 'Gemini returned invalid JSON', { provider: 'gemini' });
      }
      return fromGeminiResponse(json);
    },
  };
}
