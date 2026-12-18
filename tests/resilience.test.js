import { describe, it, expect, vi } from 'vitest';
import { backoffDelay, withRetry, createCircuitBreaker } from '../src/providers/resilience.js';
import { ProviderError } from '../src/providers/errors.js';

const transient = () => new ProviderError('unavailable', 'x');
const permanent = () => new ProviderError('bad_request', 'x');

describe('backoff with full jitter', () => {
  it('grows exponentially up to the cap, scaled by a random factor', () => {
    const max = (attempt) => backoffDelay(attempt, { baseMs: 100, capMs: 1000, random: () => 0.999999 });
    expect([0, 1, 2, 3, 4, 5].map(max)).toEqual([99, 199, 399, 799, 999, 999]);
    expect(backoffDelay(3, { baseMs: 100, capMs: 1000, random: () => 0 })).toBe(0);
  });

  it('spreads retries out (jitter)', () => {
    const delays = new Set(Array.from({ length: 50 }, () => backoffDelay(3, { baseMs: 100, capMs: 10_000 })));
    expect(delays.size).toBeGreaterThan(30);
  });
});

describe('withRetry', () => {
  it('retries transient errors and returns the eventual success', async () => {
    const fn = vi.fn().mockRejectedValueOnce(transient()).mockRejectedValueOnce(transient()).mockResolvedValue('ok');
    const onRetry = vi.fn();
    await expect(withRetry(fn, { retries: 2, baseMs: 1, onRetry })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('gives up after `retries` and throws the last error', async () => {
    const fn = vi.fn().mockRejectedValue(transient());
    await expect(withRetry(fn, { retries: 2, baseMs: 1 })).rejects.toMatchObject({ kind: 'unavailable' });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('never retries non-retryable errors', async () => {
    const fn = vi.fn().mockRejectedValue(permanent());
    await expect(withRetry(fn, { retries: 5, baseMs: 1 })).rejects.toMatchObject({ kind: 'bad_request' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops waiting when the caller aborts', async () => {
    const controller = new AbortController();
    const fn = vi.fn().mockRejectedValue(transient());
    const p = withRetry(fn, { retries: 5, baseMs: 10_000, capMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('client gone')), 10);
    await expect(p).rejects.toThrow();
    expect(fn.mock.calls.length).toBeLessThan(3);
  });
});

describe('circuit breaker', () => {
  function setup() {
    let t = 0;
    const clock = { now: () => t, advance: (ms) => { t += ms; } };
    return { breaker: createCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: clock.now }), clock };
  }

  it('opens after N consecutive transient failures, then fails fast', () => {
    const { breaker } = setup();
    for (let i = 0; i < 3; i++) {
      expect(breaker.canRequest()).toBe(true);
      breaker.onFailure(transient());
    }
    expect(breaker.snapshot().state).toBe('open');
    expect(breaker.canRequest()).toBe(false);
  });

  it('a success resets the failure count', () => {
    const { breaker } = setup();
    breaker.onFailure(transient());
    breaker.onFailure(transient());
    breaker.onSuccess();
    breaker.onFailure(transient());
    expect(breaker.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
  });

  it('ignores non-retryable errors (a bad prompt is not an outage)', () => {
    const { breaker } = setup();
    for (let i = 0; i < 10; i++) breaker.onFailure(permanent());
    expect(breaker.snapshot().state).toBe('closed');
  });

  it('after the cooldown: half-open lets exactly one trial through; success closes it', () => {
    const { breaker, clock } = setup();
    for (let i = 0; i < 3; i++) breaker.onFailure(transient());
    clock.advance(1000);
    expect(breaker.snapshot().state).toBe('half_open');
    expect(breaker.canRequest()).toBe(true); // the trial
    expect(breaker.canRequest()).toBe(false); // everyone else waits
    breaker.onSuccess();
    expect(breaker.snapshot().state).toBe('closed');
    expect(breaker.canRequest()).toBe(true);
  });

  it('a failed trial re-opens the circuit for another cooldown', () => {
    const { breaker, clock } = setup();
    for (let i = 0; i < 3; i++) breaker.onFailure(transient());
    clock.advance(1000);
    breaker.canRequest();
    breaker.onFailure(transient());
    expect(breaker.snapshot().state).toBe('open');
    clock.advance(999);
    expect(breaker.canRequest()).toBe(false);
    clock.advance(1);
    expect(breaker.canRequest()).toBe(true);
  });
});
