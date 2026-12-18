// Runs one chat completion: pick the provider for the requested model, get
// the provider key, call the adapter, and shape the answer like OpenAI's API.
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { getModel } from '../providers/catalog.js';
import { ProviderError, toAppError } from '../providers/errors.js';
import { resolveProviderKey } from './providerKeys.service.js';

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

export async function runChat({ providers, body, signal, requestId, onResolved }) {
  const { model, adapter } = resolveModel(providers, body.model);
  onResolved?.(model); // lets the caller record model/provider even if the call fails
  const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;

  const started = performance.now();
  try {
    const result = await adapter.chat(toProviderRequest(model, body), { apiKey, signal });
    return { result, model, latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    throw translateProviderError(err, requestId); // a non-provider error is a bug → 500
  }
}

/**
 * Start a streaming chat and wait for the FIRST event before returning.
 *
 * Why wait? Until we send the first byte, we can still answer with a normal
 * HTTP error status (401/429/503/504...). Once SSE headers are sent the status
 * is locked at 200 and errors can only be reported inside the stream. Waiting
 * for the first event means most failures (bad key, rate limit, provider down)
 * still get a proper status code.
 */
export async function openChatStream({ providers, body, signal, requestId, onResolved }) {
  const { model, adapter } = resolveModel(providers, body.model);
  onResolved?.(model);
  if (typeof adapter.stream !== 'function') {
    throw new AppError(400, 'streaming_not_supported', `Model "${model.id}" does not support streaming`);
  }
  const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;
  const iterator = adapter.stream(toProviderRequest(model, body), { apiKey, signal })[Symbol.asyncIterator]();
  try {
    const first = await iterator.next();
    return { model, iterator, first };
  } catch (err) {
    throw translateProviderError(err, requestId);
  }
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
