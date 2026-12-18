import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { encrypt, decrypt, parseEncryptionKey, maskSecret } from '../src/lib/crypto.js';

const key = crypto.randomBytes(32);

describe('AES-256-GCM helpers', () => {
  it('round-trips a secret', () => {
    const secret = 'AIzaSy-very-secret-provider-key';
    expect(decrypt(encrypt(secret, key), key)).toBe(secret);
  });

  it('uses a fresh IV, so the same input encrypts differently each time', () => {
    const a = encrypt('same', key);
    const b = encrypt('same', key);
    expect(a).not.toBe(b);
    expect(a.startsWith('v1:')).toBe(true);
    expect(a).not.toContain('same');
  });

  it('rejects tampered ciphertext (auth tag check)', () => {
    const parts = encrypt('secret-value', key).split(':');
    const data = Buffer.from(parts[3], 'base64');
    data[0] ^= 1; // flip one bit
    parts[3] = data.toString('base64');
    expect(() => decrypt(parts.join(':'), key)).toThrow();
  });

  it('rejects the wrong key', () => {
    const other = crypto.randomBytes(32);
    expect(() => decrypt(encrypt('secret', key), other)).toThrow();
  });

  it('rejects unknown formats', () => {
    expect(() => decrypt('plain-text', key)).toThrow(/format/);
  });

  it('parseEncryptionKey requires exactly 32 bytes', () => {
    expect(parseEncryptionKey(key.toString('base64'))).toHaveLength(32);
    expect(() => parseEncryptionKey(crypto.randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });

  it('maskSecret shows only the last 4 characters', () => {
    expect(maskSecret('abcdefgh1234')).toBe('…1234');
  });
});
