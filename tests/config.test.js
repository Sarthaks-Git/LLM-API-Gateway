import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config/config.js';

const valid = {
  MONGO_URI: 'mongodb://localhost:27017/x',
  REDIS_URL: 'redis://localhost:6379',
  ADMIN_API_KEY: 'a'.repeat(32),
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
};

describe('loadConfig', () => {
  it('applies defaults and converts PORT to a number', () => {
    const cfg = loadConfig({ ...valid, PORT: '8080' });
    expect(cfg.PORT).toBe(8080);
    expect(cfg.NODE_ENV).toBe('development');
    expect(cfg.LOG_LEVEL).toBe('info');
  });

  it('accepts TLS redis (rediss://) and Atlas (mongodb+srv://) URLs', () => {
    const cfg = loadConfig({
      MONGO_URI: 'mongodb+srv://u:p@cluster.example.net/db',
      REDIS_URL: 'rediss://default:p@host:6379',
      ADMIN_API_KEY: valid.ADMIN_API_KEY,
      ENCRYPTION_KEY: valid.ENCRYPTION_KEY,
    });
    expect(cfg.REDIS_URL.startsWith('rediss://')).toBe(true);
  });

  it('returns a frozen object so config cannot be changed at runtime', () => {
    expect(Object.isFrozen(loadConfig(valid))).toBe(true);
  });

  it('fails fast when a required variable is missing', () => {
    expect(() => loadConfig({ REDIS_URL: valid.REDIS_URL })).toThrow(/MONGO_URI/);
  });

  it('rejects an admin key that is too short to be safe', () => {
    expect(() => loadConfig({ ...valid, ADMIN_API_KEY: 'short' })).toThrow(/ADMIN_API_KEY/);
  });

  it('requires a 32-byte base64 ENCRYPTION_KEY', () => {
    expect(() => loadConfig({ ...valid, ENCRYPTION_KEY: 'too-short' })).toThrow(/ENCRYPTION_KEY/);
    expect(loadConfig(valid).PROVIDER_TIMEOUT_MS).toBe(30000);
  });

  it('rejects malformed values', () => {
    expect(() => loadConfig({ ...valid, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...valid, REDIS_URL: 'http://nope' })).toThrow(/REDIS_URL/);
  });

  it('never includes secret values in the error message', () => {
    const secret = 'mongodb-but-wrong://user:SUPERSECRET@host';
    let message = '';
    try {
      loadConfig({ ...valid, MONGO_URI: secret });
    } catch (err) {
      message = err.message;
    }
    expect(message).toMatch(/MONGO_URI/);
    expect(message).not.toMatch(/SUPERSECRET/);
  });
});
