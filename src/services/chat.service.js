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
export async function runChat({ providers, body, signal, requestId, onResolved }) {
  const { model, adapter } = resolveModel(providers, body.model);
  onResolved?.(model); // lets the caller record model/provider even if the call fails
  const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;

  const started = performance.now();
  try {
    const result = await adapter.chat(toProviderRequest(model, body), { apiKey, signal });
    return { result, model, latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err; // a bug: let the error handler 500 it
    // Full upstream detail goes to OUR logs; the client gets a clean, generic error.
    logger.warn('provider error', {
      requestId,
      provider: err.provider,
      kind: err.kind,
      upstreamStatus: err.upstreamStatus,
      detail: err.message,
    });
    throw toAppError(err);
  }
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
