// Chaos engineering switch: deliberately make a provider slow or failing, to
// SEE retries, the circuit breaker and failover work (in demos and k6 tests)
// without waiting for a real outage.
//
// Only active when CHAOS_ENABLED=true. Never enable it in production.
// State is in memory, per server instance.
import { ProviderError } from './errors.js';

export const CHAOS_KINDS = ['unavailable', 'timeout', 'rate_limited'];

export function createChaos({ random = Math.random } = {}) {
  const rules = new Map(); // provider → { failRate, failKind, latencyMs }

  async function disrupt(name, signal) {
    const rule = rules.get(name);
    if (!rule) return;
    if (rule.latencyMs) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, rule.latencyMs);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(new ProviderError('timeout', 'chaos: aborted', { provider: name })); }, { once: true });
      });
    }
    if (random() < rule.failRate) {
      throw new ProviderError(rule.failKind, `chaos: injected ${rule.failKind}`, { provider: name });
    }
  }

  /** Wrap one adapter: same contract, with chaos injected before the real call. */
  function wrap(adapter) {
    const wrapped = {
      ...adapter,
      async chat(req, ctx = {}) {
        await disrupt(adapter.name, ctx.signal);
        return adapter.chat(req, ctx);
      },
    };
    if (adapter.stream) {
      wrapped.stream = async function* stream(req, ctx = {}) {
        await disrupt(adapter.name, ctx.signal);
        yield* adapter.stream(req, ctx);
      };
    }
    return wrapped;
  }

  return {
    wrapAll(providers) {
      return Object.fromEntries(Object.entries(providers).map(([k, a]) => [k, wrap(a)]));
    },
    set(provider, { failRate = 1, failKind = 'unavailable', latencyMs = 0 }) {
      rules.set(provider, { failRate, failKind, latencyMs });
    },
    clear(provider) {
      if (provider) rules.delete(provider);
      else rules.clear();
    },
    list() {
      return [...rules].map(([provider, r]) => ({ provider, ...r }));
    },
  };
}
