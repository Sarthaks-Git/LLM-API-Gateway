import { describe, it, expect } from 'vitest';
import { generateApiKey, hashApiKey, looksLikeApiKey, safeEqual } from '../src/lib/apiKeys.js';

describe('generateApiKey', () => {
  it('creates a gwk_ key with a display prefix and a SHA-256 hash', () => {
    const { key, prefix, hash } = generateApiKey();
    expect(key).toMatch(/^gwk_[A-Za-z0-9_-]{43}$/);
    expect(prefix).toBe(key.slice(0, 12));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(hashApiKey(key));
  });

  it('never repeats (1,000 keys are all unique)', () => {
    const keys = new Set(Array.from({ length: 1000 }, () => generateApiKey().key));
    expect(keys.size).toBe(1000);
  });

  it('hash never reveals the key, and the prefix shows only 8 secret chars', () => {
    const { key, prefix, hash } = generateApiKey();
    expect(hash).not.toContain(key.slice(4));
    expect(prefix.length).toBe(12);
  });
});

describe('looksLikeApiKey', () => {
  it('accepts real keys and rejects junk', () => {
    expect(looksLikeApiKey(generateApiKey().key)).toBe(true);
    expect(looksLikeApiKey('gwk_short')).toBe(false);
    expect(looksLikeApiKey('sk-' + 'a'.repeat(43))).toBe(false);
    expect(looksLikeApiKey(undefined)).toBe(false);
  });
});

describe('safeEqual', () => {
  it('compares strings of any length without throwing', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', 'x')).toBe(false);
  });
});
