// Stores, resolves and masks the gateway's provider API keys.
//
// Resolution order for a provider's key:
//   1. a key stored via the admin API (encrypted in Mongo)  → can be rotated without a redeploy
//   2. the env var (GEMINI_API_KEY / GROQ_API_KEY)          → simplest setup
//   3. none                                                 → requests fail with 503 provider_not_configured
import config from '../config/config.js';
import { ProviderCredential, KEYED_PROVIDERS } from '../models/ProviderCredential.js';
import { encrypt, decrypt, parseEncryptionKey, maskSecret } from '../lib/crypto.js';

const encryptionKey = parseEncryptionKey(config.ENCRYPTION_KEY);
const ENV_KEYS = { gemini: config.GEMINI_API_KEY, groq: config.GROQ_API_KEY };

// Decrypted keys are cached in memory for a short time, so a chat request
// doesn't pay a DB read + decryption every time. Short TTL means a rotation
// made on another server instance is picked up within 30 s.
const CACHE_TTL_MS = 30_000;
const cache = new Map(); // provider → { value, expires }

export async function setProviderKey(provider, apiKey) {
  await ProviderCredential.findOneAndUpdate(
    { provider },
    { provider, ciphertext: encrypt(apiKey, encryptionKey), last4: maskSecret(apiKey) },
    { upsert: true, runValidators: true },
  );
  cache.delete(provider);
  return describe(provider);
}

/** Returns true if a stored key was removed (the env fallback, if any, applies again). */
export async function deleteProviderKey(provider) {
  const { deletedCount } = await ProviderCredential.deleteOne({ provider });
  cache.delete(provider);
  return deletedCount > 0;
}

/** Plaintext key for an outgoing provider call, or null. Never return this to a client. */
export async function resolveProviderKey(provider) {
  const hit = cache.get(provider);
  if (hit && hit.expires > Date.now()) return hit.value;

  const doc = await ProviderCredential.findOne({ provider }).lean();
  const value = doc ? decrypt(doc.ciphertext, encryptionKey) : (ENV_KEYS[provider] ?? null);
  cache.set(provider, { value, expires: Date.now() + CACHE_TTL_MS });
  return value;
}

/** Safe-to-show status of one provider's key. */
export async function describe(provider) {
  const doc = await ProviderCredential.findOne({ provider }).lean();
  if (doc) return { provider, configured: true, source: 'database', hint: doc.last4, updatedAt: doc.updatedAt };
  if (ENV_KEYS[provider]) return { provider, configured: true, source: 'env', hint: maskSecret(ENV_KEYS[provider]) };
  return { provider, configured: false, source: null };
}

export async function listProviderKeys() {
  return Promise.all(KEYED_PROVIDERS.map(describe));
}

/** Test helper: forget cached keys. */
export function clearProviderKeyCache() {
  cache.clear();
}
