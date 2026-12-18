// Runs one chat completion: pick the provider for the requested model, get
// the provider key, call the adapter, and shape the answer like OpenAI's API.
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { getModel } from '../providers/catalog.js';
import { ProviderError, toAppError } from '../providers/errors.js';
import { resolveProviderKey } from './providerKeys.service.js';
import { withRetry } from '../providers/resilience.js';

/** Find the catalog entry and adapter for a model id, or throw a 400. */
export function resolveModel(providers, modelId) {
  const model = getModel(modelId);
  const adapter = model && providers[model.provider];
  if (!adapter) {
    throw new AppError(400, 'unknown_model', `Unknown model "${modelId}". See GET /v1/models`);
  }
  return { model, adapter };
}

/** OpenAI-style request fields → the adapter's request shape. */
export function toProviderRequest(model, body) {
  return {
    model: model.upstream,
    messages: body.messages,
    maxTokens: body.max_tokens,
    temperature: body.temperature,
  };
}

/**
 * @returns {Promise<{ result, model, latencyMs }>}
 */
function logProviderError(err, requestId) {
  // Full upstream detail goes to OUR logs; the client gets a clean, generic error.
  logger.warn('provider error', {
    requestId,
    provider: err.provider,
    kind: err.kind,
    upstreamStatus: err.upstreamStatus,
    detail: err.message,
  });
}

/** ProviderError → logged + client-facing AppError. Anything else is a bug and is rethrown as-is. */
export function translateProviderError(err, requestId) {
  if (!(err instanceof ProviderError)) return err;
  logProviderError(err, requestId);
  return toAppError(err);
}

/**
 * The resilience loop shared by chat and streaming (M7):
 *
 *   for each candidate model (requested model, then its fallbacks):
 *     skip it if its provider's circuit breaker is open, or it has no key
 *     try `attempt(adapter, model, apiKey)`, retrying transient errors with backoff + jitter
 *     success → record it on the breaker and return
 *     failure → record it; fail over to the next candidate if the error is transient
 *               (or the provider is misconfigured), stop if the REQUEST is bad
 *
 * Throws the last provider error, translated for the client.
 */
async function withFailover({ router, modelId, signal, requestId, onResolved, attempt }) {
  const { model: requested } = resolveModel(router.providers, modelId);
  let lastErr;

  for (const model of router.candidates(requested)) {
    const adapter = router.providers[model.provider];
    const breaker = router.breakerFor(model.provider);
    onResolved?.(model, requested);

    const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;
    if (adapter.needsApiKey && !apiKey) {
      lastErr = new ProviderError('not_configured', `No key for ${model.provider}`, { provider: model.provider });
      continue; // check the key BEFORE asking the breaker, so no half-open trial is wasted
    }
    if (!breaker.canRequest()) {
      lastErr = new ProviderError('circuit_open', `Circuit open for ${model.provider}`, { provider: model.provider });
      continue;
    }

    try {
      const value = await withRetry(() => attempt(adapter, model, apiKey), {
        retries: router.retries,
        baseMs: router.retryBaseMs,
        signal,
        onRetry: (err, n, delayMs) =>
          logger.info('retrying provider', { requestId, provider: model.provider, kind: err.kind, attempt: n, delayMs }),
      });
      breaker.onSuccess();
      return { value, model, requested };
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err; // a bug: let the error handler 500 it
      breaker.onFailure(err);
      logProviderError(err, requestId);
      lastErr = err;
      const failoverWorthy = err.retryable || err.kind === 'auth';
      if (!failoverWorthy || signal?.aborted) break;
    }
  }
  throw toAppError(lastErr);
}

export async function runChat({ router, body, signal, requestId, onResolved }) {
  const started = performance.now();
  const { value: result, model, requested } = await withFailover({
    router,
    modelId: body.model,
    signal,
    requestId,
    onResolved,
    attempt: (adapter, model, apiKey) => adapter.chat(toProviderRequest(model, body), { apiKey, signal }),
  });
  return { result, model, requested, latencyMs: Math.round(performance.now() - started) };
}

/**
 * Start a streaming chat and wait for the FIRST event before returning.
 *
 * Why wait? Until we send the first byte, we can still answer with a normal
 * HTTP error status (401/429/503/504...) and we can still FAIL OVER to another
 * provider. Once SSE headers are sent, the status is locked at 200 and the
 * answer is tied to one provider.
 */
export async function openChatStream({ router, body, signal, requestId, onResolved }) {
  const { value, model, requested } = await withFailover({
    router,
    modelId: body.model,
    signal,
    requestId,
    onResolved,
    attempt: async (adapter, model, apiKey) => {
      if (typeof adapter.stream !== 'function') {
        throw new ProviderError('bad_request', `${model.provider} cannot stream`, { provider: model.provider });
      }
      const iterator = adapter.stream(toProviderRequest(model, body), { apiKey, signal })[Symbol.asyncIterator]();
      const first = await iterator.next(); // throws → retry / fail over
      return { iterator, first };
    },
  });
  return { model, requested, ...value };
}

/** One OpenAI-style streaming chunk. */
export function toChunk({ id, created, model }, delta, finishReason = null) {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model: model.id,
    provider: model.provider,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

/** Our result → OpenAI Chat Completions response JSON. */
export function toChatCompletion({ result, model }) {
  const { promptTokens, completionTokens } = result.usage;
  return {
    id: `chatcmpl-${crypto.randomUUID().replaceAll('-', '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model.id,
    provider: model.provider, // gateway extension: which provider actually answered
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: result.content },
        finish_reason: result.finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}
