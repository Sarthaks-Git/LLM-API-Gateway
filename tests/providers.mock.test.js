import { describe, it, expect } from 'vitest';
import { createMockProvider, estimateTokens } from '../src/providers/mock.js';
import { getModel, listModels } from '../src/providers/catalog.js';
import { ProviderError, toAppError, kindFromStatus } from '../src/providers/errors.js';

const msgs = [
  { role: 'system', content: 'be brief' },
  { role: 'user', content: 'hello there' },
];

describe('mock provider', () => {
  it('echoes the last user message with usage', async () => {
    const out = await createMockProvider().chat({ model: 'mock-1', messages: msgs });
    expect(out.content).toBe('Mock reply to: hello there');
    expect(out.finishReason).toBe('stop');
    expect(out.usage.promptTokens).toBe(estimateTokens('be brief') + estimateTokens('hello there'));
    expect(out.usage.completionTokens).toBeGreaterThan(0);
  });

  it('respects maxTokens with finishReason "length"', async () => {
    const out = await createMockProvider().chat({ model: 'mock-1', messages: msgs, maxTokens: 2 });
    expect(out.finishReason).toBe('length');
    expect(out.content.length).toBeLessThanOrEqual(8);
  });

  it('can be told to fail, for testing error paths', async () => {
    await expect(createMockProvider({ failWith: 'rate_limited' }).chat({ messages: msgs })).rejects.toMatchObject({
      name: 'ProviderError',
      kind: 'rate_limited',
      retryable: true,
    });
  });

  it('turns an abort during latency into a timeout', async () => {
    const p = createMockProvider({ latencyMs: 1000 }).chat({ messages: msgs }, { signal: AbortSignal.timeout(10) });
    await expect(p).rejects.toMatchObject({ kind: 'timeout' });
  });
});

describe('catalog', () => {
  it('resolves known models and rejects unknown or inherited names', () => {
    expect(getModel('mock-1')).toMatchObject({ id: 'mock-1', provider: 'mock' });
    expect(getModel('nope')).toBeNull();
    expect(getModel('toString')).toBeNull(); // no prototype tricks
    expect(listModels().map((m) => m.id)).toContain('gemini-2.5-flash-lite');
  });
});

describe('provider errors', () => {
  it('maps upstream statuses to kinds', () => {
    expect(kindFromStatus(401)).toBe('auth');
    expect(kindFromStatus(403)).toBe('auth');
    expect(kindFromStatus(429)).toBe('rate_limited');
    expect(kindFromStatus(400)).toBe('bad_request');
    expect(kindFromStatus(503)).toBe('unavailable');
  });

  it('maps kinds to client-facing errors without leaking upstream text', () => {
    const e = toAppError(new ProviderError('auth', 'API key AIza... invalid', { provider: 'gemini' }));
    expect(e.status).toBe(502);
    expect(e.code).toBe('provider_auth_error');
    expect(e.message).not.toMatch(/AIza/);
    expect(toAppError(new ProviderError('timeout', 'x')).status).toBe(504);
    expect(toAppError(new ProviderError('not_configured', 'x')).status).toBe(503);
  });

  it('only transient kinds are retryable', () => {
    expect(new ProviderError('unavailable', 'x').retryable).toBe(true);
    expect(new ProviderError('bad_request', 'x').retryable).toBe(false);
    expect(new ProviderError('auth', 'x').retryable).toBe(false);
  });
});
