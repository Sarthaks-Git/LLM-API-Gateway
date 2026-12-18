// Resilience building blocks: retries with backoff + jitter, and a circuit breaker.

/**
 * "Full jitter" exponential backoff:  delay = random(0, min(cap, base × 2^attempt))
 *
 * Exponential: each retry waits longer, giving a struggling provider room to recover.
 * Jitter: randomness spreads retries out. Without it, 1,000 clients that failed
 * at the same moment all retry at the same moment (a "thundering herd") and
 * knock the provider over again.
 */
export function backoffDelay(attempt, { baseMs = 200, capMs = 2000, random = Math.random } = {}) {
  return Math.floor(random() * Math.min(capMs, baseMs * 2 ** attempt));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

/**
 * Run fn(); on a RETRYABLE error, wait (backoff + jitter) and try again.
 * Non-retryable errors (bad request, bad key) are thrown immediately:
 * repeating the same mistake can't succeed.
 */
export async function withRetry(fn, { retries = 2, baseMs, capMs, signal, onRetry } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (!err?.retryable || attempt >= retries || signal?.aborted) throw err;
      const delay = backoffDelay(attempt, { baseMs, capMs });
      onRetry?.(err, attempt + 1, delay);
      await sleep(delay, signal);
    }
  }
}

/**
 * Circuit breaker for one provider.
 *
 *   CLOSED     normal; count consecutive failures
 *     │ failureThreshold failures in a row
 *     ▼
 *   OPEN       fail FAST without calling the provider (saves time, money and
 *     │        the provider's capacity) for cooldownMs
 *     ▼
 *   HALF_OPEN  let ONE trial request through:
 *                success → CLOSED, failure → OPEN again
 *
 * Only transient failures (retryable kinds) count: a bad prompt says nothing
 * about the provider's health.
 */
export function createCircuitBreaker({ failureThreshold = 5, cooldownMs = 30_000, now = Date.now } = {}) {
  let state = 'closed';
  let failures = 0;
  let openedAt = 0;
  let trialInFlight = false;

  return {
    /** May we call the provider right now? */
    canRequest() {
      if (state === 'open' && now() - openedAt >= cooldownMs) {
        state = 'half_open';
        trialInFlight = false;
      }
      if (state === 'closed') return true;
      if (state === 'half_open' && !trialInFlight) {
        trialInFlight = true; // exactly one trial at a time
        return true;
      }
      return false;
    },
    onSuccess() {
      state = 'closed';
      failures = 0;
      trialInFlight = false;
    },
    onFailure(err) {
      if (!err?.retryable) {
        if (state === 'half_open') trialInFlight = false; // not a health signal; allow another trial
        return;
      }
      failures++;
      if (state === 'half_open' || failures >= failureThreshold) {
        state = 'open';
        openedAt = now();
        trialInFlight = false;
      }
    },
    snapshot() {
      // Report "open" → "half_open" transition lazily, as canRequest() would.
      const s = state === 'open' && now() - openedAt >= cooldownMs ? 'half_open' : state;
      return { state: s, consecutiveFailures: failures, ...(s === 'open' && { retryInMs: cooldownMs - (now() - openedAt) }) };
    },
  };
}
