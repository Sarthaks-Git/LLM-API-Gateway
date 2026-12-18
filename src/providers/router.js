// The provider router: for a requested model, decide WHICH models/providers to
// try, in what order, and keep one circuit breaker per provider.
//
//   candidates("gemini-2.5-flash-lite")
//     → [gemini-2.5-flash-lite, llama-3.1-8b-instant, gpt-oss-20b]
//        (the requested model first, then its catalog fallbacks that are wired up)
import { getModel } from './catalog.js';
import { createCircuitBreaker } from './resilience.js';

/**
 * @param {object} opts
 * @param {Record<string, object>} opts.providers   provider name → adapter
 * @param {number} [opts.retries]                    retries per candidate before failing over
 * @param {number} [opts.retryBaseMs]
 * @param {number} [opts.failureThreshold]
 * @param {number} [opts.cooldownMs]
 */
export function createProviderRouter({ providers, retries = 2, retryBaseMs = 200, failureThreshold = 5, cooldownMs = 30_000 }) {
  const breakers = new Map();

  function breakerFor(provider) {
    if (!breakers.has(provider)) breakers.set(provider, createCircuitBreaker({ failureThreshold, cooldownMs }));
    return breakers.get(provider);
  }

  return {
    providers,
    retries,
    retryBaseMs,
    breakerFor,

    /** The requested model followed by its wired-up fallbacks (no duplicates). */
    candidates(model) {
      const out = [model];
      for (const id of model.fallbacks ?? []) {
        const m = getModel(id);
        if (m && providers[m.provider] && !out.some((x) => x.id === m.id)) out.push(m);
      }
      return out;
    },

    /** Circuit state of every wired provider (for /admin/providers/health). */
    health() {
      return Object.keys(providers).map((name) => ({ provider: name, ...breakerFor(name).snapshot() }));
    },
  };
}
