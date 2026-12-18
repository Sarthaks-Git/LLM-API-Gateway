// Encryption at rest for provider API keys (Gemini, Groq...).
//
// Unlike our own API keys (which we only need to COMPARE, so we hash them),
// provider keys must be sent to the provider in plaintext, so we need them
// back. That means reversible encryption, not hashing.
//
// AES-256-GCM is "authenticated encryption": besides hiding the data it adds
// a 16-byte auth tag. If anyone flips a single bit of the stored ciphertext,
// decryption throws instead of silently returning garbage.
//
// Stored format (one string, safe for a Mongo field):
//   v1:<iv base64>:<tag base64>:<ciphertext base64>
// The "v1" prefix lets us change algorithm or key later and still read old rows.
import crypto from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12; // 96-bit nonce: the size GCM is designed for
const VERSION = 'v1';

/** Decode and check a base64 encryption key; it must be exactly 32 bytes (256 bits). */
export function parseEncryptionKey(b64) {
  const key = Buffer.from(String(b64), 'base64');
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return key;
}

/**
 * Encrypt a UTF-8 string. A fresh random IV is used every time, so encrypting
 * the same value twice gives different output. Reusing an IV with the same key
 * is the one fatal mistake with GCM: it leaks the XOR of the plaintexts.
 */
export function encrypt(plaintext, key) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
}

/** Decrypt a value made by encrypt(). Throws if it was tampered with or the key is wrong. */
export function decrypt(payload, key) {
  const parts = String(payload).split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('Unrecognised ciphertext format');
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  // final() verifies the tag and throws "Unsupported state or unable to authenticate data".
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

/** Show the last 4 characters only, e.g. "…a1B2", so admins can tell keys apart. */
export function maskSecret(secret) {
  return `…${String(secret).slice(-4)}`;
}
