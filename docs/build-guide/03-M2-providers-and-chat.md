# Chapter 3 · M2: Providers and Chat

> **Goal:** the gateway can finally **talk to an AI model**. A client sends one OpenAI-style request to `POST /v1/chat`; the gateway looks the model up in a **catalog**, picks the right **adapter** (mock or Gemini), fetches the provider key (stored **encrypted**), calls the provider with a timeout, and returns an OpenAI-style answer. Provider failures become clean gateway errors.
>
> **Code at the end of this chapter = commit `a5a206d`.** Concepts and videos: [`docs/milestones/M2-providers-and-chat.md`](../milestones/M2-providers-and-chat.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Config](#2-config-encryption-key-and-provider-keys) · [3. Encryption](#3-encrypting-provider-keys) · [4. Provider layer](#4-the-provider-layer) · [5. Chat](#5-the-chat-endpoint) · [6. Tests](#6-tests) · [7. Run it](#7-run-it-yourself) · [8. Commits](#8-commits)

---

## 1. What we are building and why

```mermaid
sequenceDiagram
  autonumber
  participant App as Client app
  participant V1 as POST /v1/chat
  participant CS as chat.service
  participant Cat as catalog
  participant PK as providerKeys.service
  participant Ad as Gemini adapter
  participant G as Gemini API
  App->>V1: {model:"gemini-2.5-flash-lite", messages:[...]}
  V1->>V1: authKey → requireScope('chat') → validate(chatBody)
  V1->>CS: runChat({providers, body, signal})
  CS->>Cat: getModel("gemini-2.5-flash-lite")
  Cat-->>CS: {provider:"gemini", upstream:"gemini-2.5-flash-lite", price}
  CS->>PK: resolveProviderKey("gemini")
  PK-->>CS: plaintext key (decrypted, cached 30 s)
  CS->>Ad: chat({model, messages, maxTokens}, {apiKey, signal})
  Ad->>Ad: toGeminiBody (OpenAI shape → Gemini shape)
  Ad->>G: POST .../models/gemini-2.5-flash-lite:generateContent
  G-->>Ad: {candidates:[...], usageMetadata}
  Ad->>Ad: fromGeminiResponse (Gemini shape → our shape)
  Ad-->>CS: {content, finishReason, usage}
  CS-->>V1: {result, model, latencyMs}
  V1-->>App: 200 OpenAI-style chat.completion + X-Gateway-Provider
```

### The big idea: the adapter pattern

Every provider has a different API. Gemini calls the assistant `model`, puts system prompts in a separate field, and reports tokens as `usageMetadata.candidatesTokenCount`. OpenAI-style APIs use `assistant`, `messages`, `usage.completion_tokens`.

Instead of `if (provider === 'gemini') ... else if ...` everywhere, each provider gets an **adapter**: an object with the **same method**, `chat(request, ctx)`, that hides the differences:

```mermaid
flowchart LR
  CS[chat.service<br/>knows only the common shape] -->|chat request, ctx| I{{adapter interface<br/>chat → content, finishReason, usage}}
  I --> M[mock.js]
  I --> G[gemini.js]
  I --> Q[openaiCompatible.js<br/>Groq, added in M7]
```

Adding a provider = writing one new adapter file. Nothing else changes. That's the **Open/Closed principle**: open for extension, closed for modification.

### Hashing vs encryption: which secret gets which

| Secret | We need to... | So we use | Why |
|---|---|---|---|
| Client keys `gwk_...` (M1) | **compare** what the client sends with what we stored | **hash** (SHA-256, one-way) | We never need the original back. |
| Provider keys (Gemini, Groq) | **send** the original to Google | **encryption** (AES-256-GCM, two-way) | We need the plaintext back to call the provider. |

---

## 2. Config: encryption key and provider keys

**`src/config/config.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -8,4 +8,7 @@ import 'dotenv/config';
 import { z } from 'zod';
 
+// An empty value (e.g. "GEMINI_API_KEY=" in .env) means "not set".
+const optionalSecret = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());
+
 const envSchema = z.object({
   NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
@@ -21,4 +24,15 @@ const envSchema = z.object({
   //   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ADMIN_API_KEY: z.string().min(32, 'must be at least 32 characters'),
+  // 32 random bytes, base64 (44 chars). Encrypts provider API keys stored in Mongo.
+  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
+  ENCRYPTION_KEY: z
+    .string()
+    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
+  // Optional provider keys. A key stored through the admin API (encrypted in
+  // Mongo) takes priority; these env values are a fallback for simple deploys.
+  GEMINI_API_KEY: optionalSecret,
+  GROQ_API_KEY: optionalSecret,
+  // How long to wait for a provider before giving up (ms).
+  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
 });
 
```

- `optionalSecret = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional())`: `z.preprocess` runs a function **before** validation. A line like `GEMINI_API_KEY=` in `.env` gives an **empty string**, which would count as "set". We turn `''` into `undefined` = not set.
- `ENCRYPTION_KEY`: must decode from base64 to exactly **32 bytes** = 256 bits, the key size of AES-**256**. `.refine` runs our custom check.
- `GEMINI_API_KEY`, `GROQ_API_KEY`: optional. The simplest setup: put your key in `.env`.
- `PROVIDER_TIMEOUT_MS`: default 30 s, allowed 1–120 s. LLMs can take a while for long answers, but a provider that never answers must not hold the request forever.

**`.env.example`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -21,2 +21,16 @@ LOG_LEVEL=info
 #   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
 ADMIN_API_KEY=replace-me-with-a-long-random-string-of-32-plus-chars
+
+# Encrypts provider API keys stored in MongoDB (AES-256-GCM).
+# Exactly 32 random bytes, base64. Generate with:
+#   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
+# Losing it means stored provider keys can't be decrypted (re-enter them).
+ENCRYPTION_KEY=replace-me-with-32-random-bytes-base64
+
+# Optional provider keys (fallback if none is stored via the admin API).
+# Gemini: https://aistudio.google.com/apikey   Groq: https://console.groq.com/keys
+# GEMINI_API_KEY=
+# GROQ_API_KEY=
+
+# Give up on a provider after this many milliseconds.
+PROVIDER_TIMEOUT_MS=30000
```

Generate your encryption key (note: plain `base64` here, not `base64url`, because the config decodes base64):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Get a free Gemini key at <https://aistudio.google.com/apikey> and put it in `.env` as `GEMINI_API_KEY=...` (optional: everything works with the `mock-1` model without any key).

**`vitest.config.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -12,4 +12,9 @@ export default defineConfig({
       REDIS_URL: 'redis://127.0.0.1:6379/1',
       ADMIN_API_KEY: 'test-admin-key-0123456789abcdefghijklmnop',
+      // 32 bytes of 0x01, base64. Test-only, never used outside tests.
+      ENCRYPTION_KEY: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
+      // Make sure tests never pick up real provider keys from the shell.
+      GEMINI_API_KEY: '',
+      GROQ_API_KEY: '',
     },
   },
```

- A fixed test-only encryption key (32 bytes of value `1`).
- `GEMINI_API_KEY: ''` and `GROQ_API_KEY: ''`: if you have real keys in your shell environment, tests must **not** use them (tests would call the real API and spend money). Empty = not set, thanks to `optionalSecret`.

**`tests/config.test.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -6,4 +6,5 @@ const valid = {
   REDIS_URL: 'redis://localhost:6379',
   ADMIN_API_KEY: 'a'.repeat(32),
+  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
 };
 
@@ -21,4 +22,5 @@ describe('loadConfig', () => {
       REDIS_URL: 'rediss://default:p@host:6379',
       ADMIN_API_KEY: valid.ADMIN_API_KEY,
+      ENCRYPTION_KEY: valid.ENCRYPTION_KEY,
     });
     expect(cfg.REDIS_URL.startsWith('rediss://')).toBe(true);
@@ -37,4 +39,9 @@ describe('loadConfig', () => {
   });
 
+  it('requires a 32-byte base64 ENCRYPTION_KEY', () => {
+    expect(() => loadConfig({ ...valid, ENCRYPTION_KEY: 'too-short' })).toThrow(/ENCRYPTION_KEY/);
+    expect(loadConfig(valid).PROVIDER_TIMEOUT_MS).toBe(30000);
+  });
+
   it('rejects malformed values', () => {
     expect(() => loadConfig({ ...valid, PORT: 'abc' })).toThrow(/PORT/);
```

**`src/middleware/errorHandler.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -32,6 +32,8 @@ export function errorHandler(err, req, res, next) {
   }
 
-  if (status >= 500) {
-    // Unexpected bug: log details server-side, but never leak stack traces to clients.
+  // Only UNEXPECTED errors (bugs) get logged with a stack trace. An AppError
+  // with a 5xx status (e.g. provider down) was raised on purpose and already
+  // logged where it happened. Stack traces never go to clients.
+  if (status >= 500 && !(err instanceof AppError)) {
     logger.error('unhandled error', { requestId: req.id, name: err.name, stack: err.stack });
   }
```

- From now on, some **deliberate** errors are 5xx: "provider down" is a `502` we throw on purpose (and log where it happens). Logging a stack trace for those would flood the logs with noise. So the stack trace is logged only for **unexpected** errors (not `AppError`): real bugs.

---

## 3. Encrypting provider keys

### 3.1 `src/lib/crypto.js`

**`src/lib/crypto.js`**

```js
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
```

**AES-256-GCM, in plain words:**

- **AES** is the standard symmetric cipher (same key encrypts and decrypts). **256** = key size in bits.
- **GCM** (Galois/Counter Mode) is the way AES is applied to data of any length. GCM is **authenticated encryption**: besides hiding the data, it produces a 16-byte **auth tag**, a kind of checksum that can only be made with the key. If anyone changes even one bit of the stored ciphertext, decryption **fails loudly** instead of returning silently corrupted data.
- **IV** (initialisation vector, also called nonce) = 12 random bytes, new for every encryption. It makes encrypting the same key twice produce different output. **Never reuse an IV with the same key in GCM**: that leaks information about both plaintexts. `randomBytes(12)` every time avoids it.

Line by line:

- `const ALGO = 'aes-256-gcm'`, `IV_BYTES = 12` (96 bits, the size GCM is designed for), `VERSION = 'v1'`.
- `parseEncryptionKey(b64)`: `Buffer.from(String(b64), 'base64')` decodes; must be 32 bytes. Called **once** at startup by the service.
- `encrypt(plaintext, key)`:
  - `crypto.createCipheriv(ALGO, key, iv)`: a cipher object.
  - `cipher.update(plaintext, 'utf8')` encrypts the data; `cipher.final()` finishes (for GCM it returns nothing more, but must be called). `Buffer.concat` joins them.
  - `cipher.getAuthTag()`: the 16-byte tag, only available after `final()`.
  - Returns **one string**: `v1:<iv>:<tag>:<ciphertext>`, each part base64. One string fits in one Mongo field. Decryption needs all three parts.
  - **Why the `v1` prefix?** If we ever change the algorithm or rotate the encryption key, new rows say `v2` and old `v1` rows can still be read and migrated. This is called **crypto agility**.
- `decrypt(payload, key)`:
  - `split(':')` → 4 parts, first must be `v1`.
  - `const [, ivB64, tagB64, dataB64] = parts`: the leading comma **skips** the first element in destructuring.
  - `createDecipheriv(...)` with the same IV, `setAuthTag(...)` gives it the expected tag.
  - `decipher.final()` **verifies the tag** and throws `Unsupported state or unable to authenticate data` if the data or key is wrong.
- `maskSecret(secret)`: `…` + last 4 characters. Lets the admin tell keys apart ("is it the one ending `x9Q2`?") without revealing them.

**Alternatives:**

| Option | Trade-off |
|---|---|
| **AES-256-GCM with a key in env (ours)** | Simple, standard. If the server is fully compromised, the attacker has both the env key and the DB. Protects against **database-only** leaks (stolen backup, exposed Mongo). |
| A cloud KMS (AWS KMS, GCP KMS, Vault) | The master key never leaves the KMS; access is audited; rotation is managed. The professional answer, but needs a cloud account and network calls. |
| AES-CBC + HMAC | Older two-step way to get encryption + integrity. GCM does both in one standard mode. |
| Only env vars, no DB storage | Simplest. But rotating a key needs a redeploy. We support both (DB first, env fallback). |

### 3.2 `src/models/ProviderCredential.js`

**`src/models/ProviderCredential.js`**

```js
// The gateway's OWN API key for each upstream provider (Gemini, Groq).
// Stored ENCRYPTED (AES-256-GCM). A database dump alone doesn't reveal it;
// you'd also need ENCRYPTION_KEY, which lives only in the server's environment.
import mongoose from 'mongoose';

export const KEYED_PROVIDERS = ['gemini', 'groq'];

const providerCredentialSchema = new mongoose.Schema(
  {
    provider: { type: String, enum: KEYED_PROVIDERS, required: true, unique: true },
    ciphertext: { type: String, required: true }, // "v1:iv:tag:data"
    last4: { type: String, required: true }, // display only, e.g. "…a1B2"
  },
  { timestamps: true },
);

export const ProviderCredential = mongoose.model('ProviderCredential', providerCredentialSchema);
```

- `KEYED_PROVIDERS = ['gemini', 'groq']`: providers that need a key (the mock doesn't). Exported for the Zod schema.
- `provider: { ..., unique: true }`: one row per provider.
- `ciphertext`: the `v1:iv:tag:data` string. `last4`: the masked hint, stored separately so listing keys never needs to decrypt anything.

### 3.3 Admin schemas for provider keys

**`src/schemas/admin.schemas.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -4,4 +4,5 @@ import { z } from 'zod';
 import { PROJECT_STATUSES } from '../models/Project.js';
 import { SCOPES } from '../models/ApiKey.js';
+import { KEYED_PROVIDERS } from '../models/ProviderCredential.js';
 
 const name = z.string().trim().min(1).max(100);
@@ -26,2 +27,11 @@ export const createKeyBody = z.object({
   expiresInDays: z.number().int().min(1).max(365).optional(),
 });
+
+// ---- provider keys ----
+
+export const providerParams = z.object({ provider: z.enum(KEYED_PROVIDERS) });
+
+export const setProviderKeyBody = z.object({
+  // Real provider keys are 30-60 chars; the bounds just reject obvious junk.
+  apiKey: z.string().trim().min(10).max(500),
+});
```

- `providerParams`: the `:provider` in the URL must be `gemini` or `groq`.
- `setProviderKeyBody`: `apiKey` between 10 and 500 characters, trimmed (a key pasted with a trailing newline would fail at Google).

### 3.4 `src/services/providerKeys.service.js`

**`src/services/providerKeys.service.js`**

```js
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
```

- `const encryptionKey = parseEncryptionKey(config.ENCRYPTION_KEY)`: decoded **once** when the module loads.
- `const ENV_KEYS = { gemini: ..., groq: ... }`: the env fallbacks.
- **The cache:** `const cache = new Map()`, entries `{ value, expires }`. Without it, every chat request would do a database read + a decryption just to get the same key. 30 s TTL (time to live): long enough to save almost all reads, short enough that a key rotated on **another** server instance is picked up within 30 s.
- `setProviderKey(provider, apiKey)`:
  - `findOneAndUpdate({ provider }, {...}, { upsert: true, runValidators: true })`: **upsert** = update if it exists, **insert** if not. One call, no "check then insert" race.
  - `cache.delete(provider)`: the new key takes effect immediately on **this** server.
  - `return describe(provider)`: returns the masked status, never the key.
- `deleteProviderKey`: `deletedCount > 0` tells the route whether there was anything to delete (404 otherwise). After deletion the env key (if any) applies again.
- `resolveProviderKey(provider)`: the **only** function that returns a plaintext provider key. Order: cache → database (decrypt) → env → `null`. Note it caches `null` too, so a provider with no key doesn't hit the DB every request.
- `describe(provider)`: safe status: `{ configured, source: 'database' | 'env' | null, hint }`. The admin sees **where** the key comes from.
- `listProviderKeys()`: `Promise.all(KEYED_PROVIDERS.map(describe))` runs all lookups in parallel.
- `clearProviderKeyCache()`: tests call it so a cached key from one test doesn't leak into the next.

### 3.5 Admin routes for provider keys

**`src/routes/admin.routes.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -5,7 +5,15 @@ import { adminAuth } from '../middleware/adminAuth.js';
 import { validate } from '../middleware/validate.js';
 import { idParams, listQuery } from '../schemas/common.js';
-import { createProjectBody, updateProjectBody, createKeyBody } from '../schemas/admin.schemas.js';
+import {
+  createProjectBody,
+  updateProjectBody,
+  createKeyBody,
+  providerParams,
+  setProviderKeyBody,
+} from '../schemas/admin.schemas.js';
 import * as projects from '../services/projects.service.js';
 import * as keys from '../services/apiKeys.service.js';
+import * as providerKeys from '../services/providerKeys.service.js';
+import { AppError } from '../lib/errors.js';
 
 export function adminRouter({ adminKey }) {
@@ -59,4 +67,25 @@ export function adminRouter({ adminKey }) {
   });
 
+  // ---- provider keys (the gateway's own Gemini/Groq keys) ----
+  // Responses only ever contain a masked hint ("…a1B2"), never the key.
+
+  router.get('/providers', async (req, res) => {
+    res.json({ data: await providerKeys.listProviderKeys() });
+  });
+
+  router.put(
+    '/providers/:provider/key',
+    validate({ params: providerParams, body: setProviderKeyBody }),
+    async (req, res) => {
+      res.json(await providerKeys.setProviderKey(req.valid.params.provider, req.valid.body.apiKey));
+    },
+  );
+
+  router.delete('/providers/:provider/key', validate({ params: providerParams }), async (req, res) => {
+    const removed = await providerKeys.deleteProviderKey(req.valid.params.provider);
+    if (!removed) throw new AppError(404, 'provider_key_not_found', 'No stored key for this provider');
+    res.status(204).end();
+  });
+
   return router;
 }
```

- `GET /admin/providers`: status of every provider key, masked.
- `PUT /admin/providers/:provider/key`: **PUT** because it **replaces** the one key for that provider (idempotent: doing it twice gives the same state). POST would suggest "add another one".
- `DELETE /admin/providers/:provider/key`: `res.status(204).end()`: **204 No Content** = success with an empty body. 404 if nothing was stored.

---

## 4. The provider layer

### 4.1 `src/providers/errors.js`: one error language for all providers

**`src/providers/errors.js`**

```js
// One error type for everything that can go wrong while talking to a provider.
//
// Each adapter (Gemini, Groq, mock) translates its own provider's errors into
// a ProviderError with a small, fixed set of "kinds". The rest of the gateway
// (routes now, retries and failover in M7) only ever reasons about these kinds,
// never about Gemini- or Groq-specific status codes.
import { AppError } from '../lib/errors.js';

/**
 * kind:
 *   auth            the PROVIDER rejected OUR provider key (operator problem, not the client's)
 *   rate_limited    the provider said 429 / quota exhausted
 *   timeout         no answer within PROVIDER_TIMEOUT_MS
 *   unavailable     5xx from the provider, network error, malformed response
 *   bad_request     the provider rejected the request itself (e.g. prompt too long)
 *   not_configured  we have no API key for this provider
 */
export const PROVIDER_ERROR_KINDS = ['auth', 'rate_limited', 'timeout', 'unavailable', 'bad_request', 'not_configured'];

// Which kinds are worth retrying or failing over to another provider (used in M7).
const RETRYABLE = new Set(['rate_limited', 'timeout', 'unavailable']);

export class ProviderError extends Error {
  constructor(kind, message, { provider, upstreamStatus } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.provider = provider;
    this.upstreamStatus = upstreamStatus;
    this.retryable = RETRYABLE.has(kind);
  }
}

// How each kind looks to OUR client. Note "auth" becomes 502, not 401: the
// client's gateway key was fine; it's the gateway's provider key that failed.
// Telling the client "401" would make them think THEIR key is wrong.
const TO_HTTP = {
  auth: [502, 'provider_auth_error', 'The gateway could not authenticate with the provider'],
  rate_limited: [503, 'provider_rate_limited', 'The provider is rate limiting requests; try again shortly'],
  timeout: [504, 'provider_timeout', 'The provider did not respond in time'],
  unavailable: [502, 'provider_unavailable', 'The provider is unavailable'],
  bad_request: [400, 'provider_rejected_request', 'The provider rejected the request'],
  not_configured: [503, 'provider_not_configured', 'No API key is configured for this provider'],
};

/** Convert a ProviderError into the AppError the client sees. Upstream messages are NOT forwarded (they can contain internals). */
export function toAppError(err) {
  const [status, code, message] = TO_HTTP[err.kind] ?? TO_HTTP.unavailable;
  return new AppError(status, code, message, { provider: err.provider });
}

/** Map an upstream HTTP status to a kind. Shared by all HTTP-based adapters. */
export function kindFromStatus(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 408) return 'timeout';
  if (status >= 500) return 'unavailable';
  if (status >= 400) return 'bad_request';
  return 'unavailable';
}
```

**Why?** Gemini says `429 RESOURCE_EXHAUSTED`, Groq says `429 rate_limit_exceeded`, a network cable says `ECONNRESET`. If the rest of the gateway had to understand all of them, every provider would leak into every file. Instead, each adapter translates its errors into **one of six kinds**, and everything else only knows the kinds.

- The six **kinds** (comment at the top) cover every way a provider call can fail.
- `RETRYABLE = new Set(['rate_limited', 'timeout', 'unavailable'])`: **transient** problems that might succeed if tried again (or on another provider). `auth` and `bad_request` will fail the same way every time, so retrying them is pointless. Used in M7.
- `class ProviderError extends Error`: carries `kind`, `provider`, `upstreamStatus` (the provider's HTTP status, for logs) and `retryable`.
- `TO_HTTP`: how each kind looks to **our** client:
  - `auth → 502`, **not 401!** A 401 would tell the client "your key is wrong", but their `gwk_` key was fine. It's the **gateway's** provider key that failed. 502 Bad Gateway = "the server upstream of me misbehaved".
  - `rate_limited → 503` (Service Unavailable, try later), `timeout → 504` (Gateway Timeout), `unavailable → 502`, `bad_request → 400` (e.g. the prompt was too long for that model), `not_configured → 503`.
- `toAppError(err)`: converts, using **our own** generic messages. The provider's message is **not** forwarded: it can contain internal details (account ids, quota names, sometimes parts of keys).
- `kindFromStatus(status)`: the shared status → kind mapping for HTTP-based adapters. 401/403 → auth, 429 → rate_limited, 408 → timeout, 5xx → unavailable, other 4xx → bad_request.

### 4.2 `src/providers/catalog.js`: which model is where, and what it costs

**`src/providers/catalog.js`**

```js
// The model catalog: every model a client may ask for, which provider serves
// it, and what it costs.
//
// Clients send `"model": "gemini-2.5-flash-lite"` and never need to know which
// provider or URL is behind it. Changing providers or prices is a change to
// this one file, not to client code.
//
// Prices are USD per 1 MILLION tokens (how providers publish them). Checked
// against the Gemini and Groq pricing pages on 2026-12-18. Prices change, so
// re-check before relying on cost numbers. Prices marked `estimated` were not
// published (Groq lists them as "contact sales").
export const MODELS = {
  // Free, offline, deterministic. Used in tests, demos and load tests.
  'mock-1': { provider: 'mock', upstream: 'mock-1', price: { input: 0, output: 0 } },

  // Google Gemini (all have a free tier in AI Studio)
  'gemini-2.5-flash-lite': { provider: 'gemini', upstream: 'gemini-2.5-flash-lite', price: { input: 0.1, output: 0.4 } },
  'gemini-3.1-flash-lite': { provider: 'gemini', upstream: 'gemini-3.1-flash-lite', price: { input: 0.25, output: 1.5 } },
  'gemini-3-flash-preview': { provider: 'gemini', upstream: 'gemini-3-flash-preview', price: { input: 0.5, output: 3.0 } },

  // Groq (OpenAI-compatible API), added in M7
  'gpt-oss-20b': { provider: 'groq', upstream: 'openai/gpt-oss-20b', price: { input: 0.17, output: 0.36 } },
  'gpt-oss-120b': { provider: 'groq', upstream: 'openai/gpt-oss-120b', price: { input: 0.33, output: 0.71 } },
  'llama-3.1-8b-instant': { provider: 'groq', upstream: 'llama-3.1-8b-instant', price: { input: 0.05, output: 0.08, estimated: true } },
};

export function getModel(id) {
  return Object.hasOwn(MODELS, id) ? { id, ...MODELS[id] } : null;
}

export function listModels() {
  return Object.entries(MODELS).map(([id, m]) => ({ id, provider: m.provider }));
}
```

- `MODELS`: **our** model names → `{ provider, upstream, price }`.
  - `provider`: which adapter serves it.
  - `upstream`: the name the provider uses (Groq calls it `openai/gpt-oss-20b`; clients just say `gpt-oss-20b`).
  - `price`: USD per **1 million** tokens, `input` (prompt) and `output` (completion) separately: output costs more. Used for cost in M3 and budgets in M6.
- The Groq entries are already listed (their adapter arrives in M7). Until then, `GET /v1/models` hides them because no `groq` adapter is registered.
- `mock-1`: price 0. Free, offline, deterministic: used in tests, demos and load tests.
- `getModel(id)`: `Object.hasOwn(MODELS, id)` instead of `MODELS[id]`: **important**. `MODELS['toString']` or `MODELS['__proto__']` exist on every object through its prototype! `hasOwn` only accepts our own keys, so a client sending `"model": "constructor"` gets a clean 400. Returns `{ id, ...entry }`.
- `listModels()`: `[{ id, provider }]` for `GET /v1/models`.

**Alternative:** storing the catalog in MongoDB so the admin can edit it without a deploy. More flexible, more code. A file in git is simple and every price change is reviewed in a commit.

### 4.3 `src/providers/mock.js`: a fake provider

**`src/providers/mock.js`**

```js
// The mock provider: behaves like a real LLM provider without network or cost.
//
// Every adapter has the same shape (the "adapter pattern"):
//
//   chat(request, ctx) → Promise<{ content, finishReason, usage }>
//     request: { model, messages: [{ role, content }], maxTokens?, temperature? }
//     ctx:     { apiKey, signal }   signal aborts the call (timeout / client gone)
//     usage:   { promptTokens, completionTokens }
//
// Routes only ever call chat(); they don't know or care which provider runs it.
import { ProviderError } from './errors.js';

/** Rough token estimate: ~4 characters per token for English text. */
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

/**
 * @param {object} [opts]
 * @param {number} [opts.latencyMs]  pretend the model takes this long
 * @param {string} [opts.failWith]   always throw a ProviderError of this kind (for tests)
 */
export function createMockProvider({ latencyMs = 0, failWith } = {}) {
  return {
    name: 'mock',
    needsApiKey: false,

    async chat({ messages, maxTokens }, { signal } = {}) {
      if (latencyMs) {
        try {
          await sleep(latencyMs, signal);
        } catch {
          throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
        }
      }
      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });

      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      let content = `Mock reply to: ${lastUser?.content ?? ''}`;
      let finishReason = 'stop';
      // Respect max_tokens like a real model: cut the answer off and say so.
      if (maxTokens && estimateTokens(content) > maxTokens) {
        content = content.slice(0, maxTokens * 4);
        finishReason = 'length';
      }
      const promptTokens = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
      return { content, finishReason, usage: { promptTokens, completionTokens: estimateTokens(content) } };
    },
  };
}
```

- The **adapter contract** (top comment): `chat(request, ctx)` → `{ content, finishReason, usage }`. Every adapter follows exactly this.
- `estimateTokens(text)`: ~4 characters per token for English. `Math.max(1, ...)`: never 0. Exported: budgets (M6) use it to estimate prompt cost before the call.
- `sleep(ms, signal)`: a cancellable wait.
  - `if (signal?.aborted) return reject(signal.reason)`: already cancelled → fail now.
  - `signal?.addEventListener('abort', () => { clearTimeout(t); reject(...) }, { once: true })`: if cancelled while waiting, stop the timer and fail. `{ once: true }` removes the listener after it fires.
- `createMockProvider({ latencyMs = 0, failWith } = {})`: a **factory** with test knobs: pretend to be slow (`latencyMs`) or always fail with a given kind (`failWith`). Tests use these to exercise timeouts and every error path without a real provider.
- `needsApiKey: false`: tells `chat.service` not to look up a key.
- `chat(...)`:
  - an abort during the fake latency → `ProviderError('timeout')`, like a real adapter.
  - `[...messages].reverse().find((m) => m.role === 'user')`: the **last** user message. `[...messages]` copies first, because `.reverse()` changes the array in place, and we must not modify the caller's data.
  - Answers `Mock reply to: <message>`.
  - Respects `maxTokens`: cuts the answer and sets `finishReason: 'length'`, exactly as real models do.
  - Usage: estimated prompt and completion tokens.

### 4.4 `src/providers/gemini.js`: the real thing

**`src/providers/gemini.js`**

```js
// Google Gemini adapter: translates our OpenAI-style request into Gemini's
// generateContent format, and Gemini's response/errors back into ours.
//
//   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
//   header x-goog-api-key: <key>   (header, not ?key=..., so the key never lands in URL logs)
//
// We call the REST API with Node's built-in fetch instead of Google's SDK:
// fewer dependencies, and every byte on the wire is visible in this file.
import { ProviderError, kindFromStatus } from './errors.js';

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

// Gemini's finish reasons → OpenAI-style ones.
const FINISH = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter', PROHIBITED_CONTENT: 'content_filter', BLOCKLIST: 'content_filter', SPII: 'content_filter' };

/**
 * OpenAI-style messages → Gemini body.
 * - "system" messages become systemInstruction (Gemini keeps them separate).
 * - "assistant" is called "model" in Gemini.
 */
export function toGeminiBody({ messages, maxTokens, temperature }) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));

  const body = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const generationConfig = {};
  if (maxTokens !== undefined) generationConfig.maxOutputTokens = maxTokens;
  if (temperature !== undefined) generationConfig.temperature = temperature;
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  return body;
}

/** Gemini response JSON → our result shape. */
export function fromGeminiResponse(json) {
  const candidate = json?.candidates?.[0];
  if (!candidate) {
    // No candidates usually means the PROMPT itself was blocked by safety filters.
    if (json?.promptFeedback?.blockReason) {
      return { content: '', finishReason: 'content_filter', usage: usageOf(json) };
    }
    throw new ProviderError('unavailable', 'Gemini returned no candidates', { provider: 'gemini' });
  }
  const content = (candidate.content?.parts ?? []).map((p) => p.text ?? '').join('');
  return { content, finishReason: FINISH[candidate.finishReason] ?? 'other', usage: usageOf(json) };
}

function usageOf(json) {
  const u = json?.usageMetadata ?? {};
  // "Thinking" models spend hidden reasoning tokens. They're billed as output,
  // so we count them as completion tokens to keep cost numbers honest.
  return {
    promptTokens: u.promptTokenCount ?? 0,
    completionTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
  };
}

/**
 * @param {object} opts
 * @param {number} opts.timeoutMs
 * @param {typeof fetch} [opts.fetchImpl]  injected in tests so no real network is used
 * @param {string} [opts.baseUrl]
 */
export function createGeminiProvider({ timeoutMs, fetchImpl = fetch, baseUrl = BASE_URL }) {
  return {
    name: 'gemini',
    needsApiKey: true,

    async chat(request, { apiKey, signal } = {}) {
      if (!apiKey) throw new ProviderError('not_configured', 'No Gemini API key', { provider: 'gemini' });

      // Abort on EITHER our timeout OR the caller's signal (e.g. client disconnected).
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

      let res;
      try {
        res = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(request.model)}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(toGeminiBody(request)),
          signal: combined,
        });
      } catch (err) {
        const kind = err?.name === 'TimeoutError' || timeout.aborted ? 'timeout' : 'unavailable';
        throw new ProviderError(kind, `Gemini request failed: ${err?.name}`, { provider: 'gemini' });
      }

      if (!res.ok) {
        // Read the body for our logs, but never pass it to the client.
        const text = await res.text().catch(() => '');
        throw new ProviderError(kindFromStatus(res.status), `Gemini HTTP ${res.status}: ${text.slice(0, 200)}`, {
          provider: 'gemini',
          upstreamStatus: res.status,
        });
      }

      let json;
      try {
        json = await res.json();
      } catch {
        throw new ProviderError('unavailable', 'Gemini returned invalid JSON', { provider: 'gemini' });
      }
      return fromGeminiResponse(json);
    },
  };
}
```

**Header comment:** the key goes in the `x-goog-api-key` **header**, not `?key=...` in the URL. URLs end up in proxy logs, server logs, browser history; headers usually don't.

**Why `fetch` instead of Google's SDK (`@google/genai`)?** Node 18+ has `fetch` built in. One less dependency, and every byte we send is visible in this file, so you can understand and debug it. An SDK would be fine too, but would hide the HTTP details we want to learn.

- `FINISH`: Gemini's reasons → OpenAI's. `STOP → stop`, `MAX_TOKENS → length`, and the various safety blocks → `content_filter`.
- `toGeminiBody({ messages, maxTokens, temperature })`: the request translation.
  - **System messages:** Gemini doesn't allow `system` inside `contents`; it has a separate `systemInstruction`. So we filter them out and join them.
  - `role: m.role === 'assistant' ? 'model' : 'user'`: Gemini's name for the assistant is `model`.
  - Each message becomes `{ role, parts: [{ text }] }`: Gemini messages can have several parts (text, images); we only send text.
  - `generationConfig` is only added if something is in it: `maxOutputTokens`, `temperature`. Don't send what the client didn't ask for; let the provider use its defaults.
  - Exported so tests can check the translation without any HTTP.
- `fromGeminiResponse(json)`: the response translation.
  - `json?.candidates?.[0]`: optional chaining all the way: a malformed response must not crash with "cannot read property of undefined".
  - No candidates + `promptFeedback.blockReason` → the **prompt** was blocked by safety filters: return empty content with `content_filter` (not an error: the request was processed correctly).
  - No candidates otherwise → `ProviderError('unavailable')`.
  - `parts.map((p) => p.text ?? '').join('')`: join all text parts.
- `usageOf(json)`: `promptTokenCount`, and completion = `candidatesTokenCount + thoughtsTokenCount`. "Thinking" models (Gemini 2.5+) use hidden reasoning tokens that are **billed as output**. Ignoring them would under-report cost.
- `createGeminiProvider({ timeoutMs, fetchImpl = fetch, baseUrl = BASE_URL })`:
  - `fetchImpl` is **injectable**: tests pass a fake `fetch` that returns canned responses. No network, no key, no cost, and every error status can be simulated.
- `chat(request, { apiKey, signal })`:
  - No key → `not_configured`.
  - **Timeouts with `AbortSignal`:**
    - `AbortSignal.timeout(timeoutMs)`: a signal that fires after N ms.
    - `AbortSignal.any([signal, timeout])`: fires when **either** fires: our timeout **or** the caller's signal (the client disconnected; no point waiting for an answer nobody will read, and the provider stops billing us sooner).
    - Passed to `fetch` via `signal: combined`: when it fires, fetch is cancelled.
  - `encodeURIComponent(request.model)`: never put raw values in a URL path.
  - `catch (err)` around fetch: fetch throws on **network** problems (DNS, connection refused) and on abort. `TimeoutError` or `timeout.aborted` → `timeout`; anything else → `unavailable`.
  - `if (!res.ok)`: `fetch` does **not** throw on HTTP errors like 429 or 500; you check `res.ok` (true for 200–299). Read the body for our logs (first 200 characters), map the status to a kind.
  - `await res.json()` in a try: a proxy returning an HTML error page with status 200 would otherwise crash with a JSON parse error.

### 4.5 `src/providers/index.js`: the registry

**`src/providers/index.js`**

```js
// The provider registry: provider name → adapter instance.
// createApp() receives this as a dependency, so tests can inject fakes
// (e.g. a mock that always fails) without touching the network.
import config from '../config/config.js';
import { createMockProvider } from './mock.js';
import { createGeminiProvider } from './gemini.js';

export function createProviders({ timeoutMs = config.PROVIDER_TIMEOUT_MS } = {}) {
  return {
    mock: createMockProvider(),
    gemini: createGeminiProvider({ timeoutMs }),
  };
}
```

- One object: provider name → adapter instance. `createApp` receives this object as a dependency (default: `createProviders()`), and tests pass their own: `{ mock: createMockProvider({ failWith: 'timeout' }) }`.

---

## 5. The chat endpoint

### 5.1 `src/schemas/chat.schemas.js`

**`src/schemas/chat.schemas.js`**

```js
// Shape of POST /v1/chat, deliberately close to OpenAI's Chat Completions API,
// the format most LLM client libraries already speak. A client written for
// OpenAI can point at the gateway with minimal changes.
import { z } from 'zod';

const message = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  // 100k chars ≈ 25k tokens per message; the 1 MB body limit caps the total.
  content: z.string().min(1).max(100_000),
});

export const chatBody = z.object({
  model: z.string().trim().min(1).max(100),
  messages: z
    .array(message)
    .min(1)
    .max(200)
    .refine((ms) => ms.some((m) => m.role === 'user'), { message: 'must include at least one user message' }),
  // Caps how long the answer can be, which also caps its cost.
  max_tokens: z.number().int().min(1).max(32_768).optional(),
  // 0 = focused/deterministic, 2 = very random.
  temperature: z.number().min(0).max(2).optional(),
  stream: z.boolean().optional(),
});
```

**Why copy OpenAI's format?** It's what most LLM client libraries and developers already know. An app written for OpenAI can switch to the gateway by changing the URL and the key. Gemini's format would force every client to learn it.

- `message`: `role` is one of three; `content` 1 to 100,000 characters (~25k tokens).
- `messages`: 1 to 200 messages, **at least one** from the user (`.refine`). A conversation with only a system prompt makes no sense.
- `max_tokens`: caps the answer length, and therefore its **cost**. Up to 32,768.
- `temperature`: 0 (focused, predictable) to 2 (creative, random).
- `stream`: accepted by the schema now, implemented in M4.
- Snake case (`max_tokens`) like OpenAI, even though our JS is camelCase. The API matches the standard; `toProviderRequest` converts it.

### 5.2 `src/services/chat.service.js`

**`src/services/chat.service.js`**

```js
// Runs one chat completion: pick the provider for the requested model, get
// the provider key, call the adapter, and shape the answer like OpenAI's API.
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { getModel } from '../providers/catalog.js';
import { ProviderError, toAppError } from '../providers/errors.js';
import { resolveProviderKey } from './providerKeys.service.js';

/** Find the catalog entry and adapter for a model id, or throw a 400. */
export function resolveModel(providers, modelId) {
  const model = getModel(modelId);
  const adapter = model && providers[model.provider];
  if (!adapter) {
    throw new AppError(400, 'unknown_model', `Unknown model "${modelId}". See GET /v1/models`);
  }
  return { model, adapter };
}

/** OpenAI-style request fields → the adapter's request shape. */
export function toProviderRequest(model, body) {
  return {
    model: model.upstream,
    messages: body.messages,
    maxTokens: body.max_tokens,
    temperature: body.temperature,
  };
}

/**
 * @returns {Promise<{ result, model, latencyMs }>}
 */
export async function runChat({ providers, body, signal, requestId }) {
  const { model, adapter } = resolveModel(providers, body.model);
  const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;

  const started = performance.now();
  try {
    const result = await adapter.chat(toProviderRequest(model, body), { apiKey, signal });
    return { result, model, latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err; // a bug: let the error handler 500 it
    // Full upstream detail goes to OUR logs; the client gets a clean, generic error.
    logger.warn('provider error', {
      requestId,
      provider: err.provider,
      kind: err.kind,
      upstreamStatus: err.upstreamStatus,
      detail: err.message,
    });
    throw toAppError(err);
  }
}

/** Our result → OpenAI Chat Completions response JSON. */
export function toChatCompletion({ result, model }) {
  const { promptTokens, completionTokens } = result.usage;
  return {
    id: `chatcmpl-${crypto.randomUUID().replaceAll('-', '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model.id,
    provider: model.provider, // gateway extension: which provider actually answered
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: result.content },
        finish_reason: result.finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}
```

- `resolveModel(providers, modelId)`: catalog entry + adapter. Unknown model, **or** a known model whose provider isn't registered → `400 unknown_model` pointing to `GET /v1/models`.
- `toProviderRequest(model, body)`: our public API names → the adapter's internal names: `model.upstream`, `max_tokens → maxTokens`. Adapters never see the client's raw body.
- `runChat({ providers, body, signal, requestId })`:
  - `adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined`: only real providers need a key.
  - `performance.now()`: a high-resolution clock in milliseconds, made for measuring durations. `Date.now()` can jump if the system clock is adjusted.
  - On a `ProviderError`: log **everything** for us (provider, kind, upstream status, the upstream message), then throw the clean `toAppError` for the client. Any other error is a bug: re-thrown as-is, so the error handler logs it with a stack trace and returns a 500.
- `toChatCompletion({ result, model })`: builds the OpenAI-style response:
  - `id: 'chatcmpl-' + randomUUID without dashes`: same style as OpenAI ids.
  - `created`: **seconds** since 1970 (OpenAI uses seconds, JS uses milliseconds, hence `/ 1000`).
  - `provider`: our own extra field: which provider really answered.
  - `choices[0].message` and `finish_reason`, `usage` in snake_case.

### 5.3 `src/routes/v1.routes.js`: `/v1/models` and `/v1/chat`

**`src/routes/v1.routes.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -1,8 +1,24 @@
 // Client-facing API. Every route needs a valid project API key.
-// M2 adds POST /v1/chat here.
 import { Router } from 'express';
-import { authKey } from '../middleware/authKey.js';
+import { authKey, requireScope } from '../middleware/authKey.js';
+import { validate } from '../middleware/validate.js';
+import { chatBody } from '../schemas/chat.schemas.js';
+import { AppError } from '../lib/errors.js';
+import { listModels } from '../providers/catalog.js';
+import { runChat, toChatCompletion } from '../services/chat.service.js';
 
-export function v1Router() {
+/** An AbortSignal that fires if the client hangs up before we answer. */
+function clientGoneSignal(res) {
+  const controller = new AbortController();
+  // Listen on the RESPONSE: req 'close' also fires once the request body has
+  // been fully read, which would abort every request. res 'close' before the
+  // response finished means the connection really dropped.
+  res.on('close', () => {
+    if (!res.writableFinished) controller.abort(new Error('client disconnected'));
+  });
+  return controller.signal;
+}
+
+export function v1Router({ providers }) {
   const router = Router();
   router.use(authKey);
@@ -17,4 +33,20 @@ export function v1Router() {
   });
 
+  // Models a client can ask for (only those whose provider is wired up).
+  router.get('/models', (req, res) => {
+    res.json({ object: 'list', data: listModels().filter((m) => providers[m.provider]) });
+  });
+
+  router.post('/chat', requireScope('chat'), validate({ body: chatBody }), async (req, res) => {
+    const body = req.valid.body;
+    if (body.stream) {
+      throw new AppError(400, 'streaming_not_supported', 'Streaming is not supported yet; omit "stream"');
+    }
+    const out = await runChat({ providers, body, signal: clientGoneSignal(res), requestId: req.id });
+    res.set('X-Gateway-Provider', out.model.provider);
+    res.set('X-Gateway-Latency-Ms', String(out.latencyMs));
+    res.json(toChatCompletion(out));
+  });
+
   return router;
 }
```

- `clientGoneSignal(res)`: an `AbortSignal` that fires when the client **hangs up** before we answer.
  - `AbortController` creates a signal you can fire yourself with `.abort()`.
  - Listens on `res` `'close'`, and only aborts if `!res.writableFinished` (we hadn't finished sending). The comment explains a real trap: `req`'s `'close'` event also fires when the request **body** has been fully read, which would abort every single request.
  - The signal goes through `runChat` into the adapter's `fetch`: a disconnected client cancels the provider call.
- `v1Router({ providers })`: now receives the registry.
- `GET /v1/models`: `listModels().filter((m) => providers[m.provider])`: only models we can actually serve.
- `POST /v1/chat`: middleware chain `requireScope('chat')` → `validate({ body: chatBody })` → handler.
  - `stream: true` → 400 for now (M4 implements it).
  - Two **response headers** with gateway information: `X-Gateway-Provider` (who answered), `X-Gateway-Latency-Ms` (how long the provider took). Custom headers let clients see this without changing the standard body.

### 5.4 `src/app.js`

**`src/app.js`** (changes from M1 to M2: `+` lines added, `-` lines removed)

```diff
@@ -14,8 +14,10 @@ import config from './config/config.js';
 import { isMongoReady } from './config/db.js';
 import { isRedisReady } from './config/redis.js';
+import { createProviders } from './providers/index.js';
 
 export function createApp({
   checks = { mongo: isMongoReady, redis: isRedisReady },
   adminKey = config.ADMIN_API_KEY,
+  providers = createProviders(),
 } = {}) {
   const app = express();
@@ -31,5 +33,5 @@ export function createApp({
   app.use(healthRouter(checks));
   app.use('/admin', adminRouter({ adminKey }));
-  app.use('/v1', v1Router());
+  app.use('/v1', v1Router({ providers }));
 
   app.use(notFound);
```

- `providers = createProviders()`: a new injectable dependency, passed to the v1 router.

---

## 6. Tests

**`tests/crypto.test.js`**

```js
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
```

Proves the encryption properties: round-trip works; the **same** input encrypts **differently** each time (fresh IV); **tampering** with the ciphertext makes decryption throw (the auth tag works); the **wrong key** throws; garbage formats throw; the key must be exactly 32 bytes; masking shows only 4 characters.

**`tests/providers.mock.test.js`**

```js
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
```

Tests the mock adapter, the catalog and the error mapping, all without a database:

- the mock echoes, counts usage, respects `maxTokens`, can be told to fail, and turns an abort into a timeout;
- the catalog rejects unknown **and inherited** names (`toString`, `__proto__`: the `Object.hasOwn` check);
- statuses map to the right kinds; client-facing errors **don't contain the upstream message**; only transient kinds are retryable.

**`tests/providers.gemini.test.js`**

```js
import { describe, it, expect, vi } from 'vitest';
import { createGeminiProvider, toGeminiBody, fromGeminiResponse } from '../src/providers/gemini.js';

const request = {
  model: 'gemini-2.5-flash-lite',
  messages: [
    { role: 'system', content: 'You are terse.' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello.' },
    { role: 'user', content: 'What is 2+2?' },
  ],
  maxTokens: 50,
  temperature: 0.2,
};

const okJson = {
  candidates: [{ content: { role: 'model', parts: [{ text: '4' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1, thoughtsTokenCount: 3, totalTokenCount: 16 },
};

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Gemini request/response mapping', () => {
  it('moves system messages to systemInstruction and renames assistant to model', () => {
    const body = toGeminiBody(request);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'You are terse.' }] });
    expect(body.contents.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    expect(body.generationConfig).toEqual({ maxOutputTokens: 50, temperature: 0.2 });
  });

  it('omits optional fields that were not given', () => {
    const body = toGeminiBody({ messages: [{ role: 'user', content: 'x' }] });
    expect(body).toEqual({ contents: [{ role: 'user', parts: [{ text: 'x' }] }] });
  });

  it('parses text, finish reason and usage (thinking tokens count as output)', () => {
    expect(fromGeminiResponse(okJson)).toEqual({
      content: '4',
      finishReason: 'stop',
      usage: { promptTokens: 12, completionTokens: 4 },
    });
    const long = { ...okJson, candidates: [{ ...okJson.candidates[0], finishReason: 'MAX_TOKENS' }] };
    expect(fromGeminiResponse(long).finishReason).toBe('length');
  });

  it('treats a blocked prompt as content_filter', () => {
    const out = fromGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 5 } });
    expect(out.finishReason).toBe('content_filter');
  });
});

describe('Gemini adapter', () => {
  it('calls the right URL with the key in a header, not the URL', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, okJson));
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl });
    const out = await gemini.chat(request, { apiKey: 'test-key' });

    expect(out.content).toBe('4');
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent');
    expect(url).not.toContain('test-key');
    expect(init.headers['x-goog-api-key']).toBe('test-key');
    expect(JSON.parse(init.body).contents).toHaveLength(3);
  });

  it('refuses to call without a key', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: vi.fn() });
    await expect(gemini.chat(request, {})).rejects.toMatchObject({ kind: 'not_configured' });
  });

  it.each([
    [400, 'bad_request'],
    [403, 'auth'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [503, 'unavailable'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => jsonResponse(status, { error: {} }) });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind, upstreamStatus: status });
  });

  it('times out slow responses', async () => {
    // A fetch that never answers until it is aborted, like a hung server.
    const hang = (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const gemini = createGeminiProvider({ timeoutMs: 20, fetchImpl: hang });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'timeout', retryable: true });
  });

  it('treats network errors as unavailable', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('treats invalid JSON as unavailable', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('<html>', { status: 200 }) });
    await expect(gemini.chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
```

- **Mapping tests** (pure functions): system → `systemInstruction`, assistant → `model`, optional fields left out when not given, thinking tokens counted as output, a blocked prompt → `content_filter`.
- **Adapter tests** with a fake fetch, `vi.fn(...)`: a **mock function** that records how it was called, so the test can check `fetchImpl.mock.calls[0]` (the URL and headers). They prove: the key is in the **header and not the URL**; no key → no call; each HTTP status maps to the right kind (`it.each` with a table); a slow response **times out**; network errors and invalid JSON become `unavailable`.
- `new Response(body, { status })`: the same `Response` class real `fetch` returns (built into Node), so the adapter can't tell it's fake.

**`tests/admin.providers.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ProviderCredential } from '../src/models/ProviderCredential.js';
import { resolveProviderKey, clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const app = createApp({ checks: {} });
const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);
const SECRET = 'AIzaSyTEST-not-a-real-key-1234';

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
});

describe('admin provider keys', () => {
  it('lists providers as unconfigured by default', async () => {
    const res = await admin('get', '/admin/providers');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { provider: 'gemini', configured: false, source: null },
      { provider: 'groq', configured: false, source: null },
    ]);
  });

  it('stores a key encrypted and only ever shows a masked hint', async () => {
    const res = await admin('put', '/admin/providers/gemini/key').send({ apiKey: SECRET });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'gemini', configured: true, source: 'database', hint: '…1234' });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);

    const stored = await ProviderCredential.findOne({ provider: 'gemini' }).lean();
    expect(stored.ciphertext).toMatch(/^v1:/);
    expect(JSON.stringify(stored)).not.toContain(SECRET); // not in plaintext anywhere in the row

    expect(await resolveProviderKey('gemini')).toBe(SECRET); // but the gateway can decrypt it
  });

  it('replaces a key on a second PUT (upsert, one row per provider)', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: SECRET });
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'second-key-abcdefgh9999' });
    expect(await ProviderCredential.countDocuments()).toBe(1);
    expect(await resolveProviderKey('gemini')).toBe('second-key-abcdefgh9999');
  });

  it('deletes a stored key, and 404s when there is none', async () => {
    await admin('put', '/admin/providers/groq/key').send({ apiKey: SECRET });
    expect((await admin('delete', '/admin/providers/groq/key')).status).toBe(204);
    expect(await resolveProviderKey('groq')).toBeNull();
    const res = await admin('delete', '/admin/providers/groq/key');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('provider_key_not_found');
  });

  it('validates provider name and key', async () => {
    expect((await admin('put', '/admin/providers/openai/key').send({ apiKey: SECRET })).status).toBe(400);
    expect((await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'short' })).status).toBe(400);
  });

  it('requires the admin token', async () => {
    expect((await request(app).get('/admin/providers')).status).toBe(401);
  });
});
```

Proves: providers start unconfigured; a stored key is **encrypted in the database** (the test reads the raw document and checks the plaintext isn't in it) and responses only show the masked hint; a second PUT replaces (upsert: still one row); DELETE works and 404s when empty; bad provider names and keys are rejected; the admin token is required.

**`tests/chat.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ApiKey } from '../src/models/ApiKey.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;

// A fake Gemini HTTP API, so these tests never touch the network.
const geminiFetch = vi.fn(async () =>
  new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Paris' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 1 },
    }),
    { status: 200 },
  ),
);

const app = createApp({
  checks: {},
  providers: {
    mock: createMockProvider(),
    gemini: createGeminiProvider({ timeoutMs: 1000, fetchImpl: geminiFetch }),
  },
});

const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);
const chat = (key, body) => request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`).send(body);
const hello = { model: 'mock-1', messages: [{ role: 'user', content: 'hello' }] };

let key;
beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
  geminiFetch.mockClear();
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  ({ body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
});

describe('POST /v1/chat', () => {
  it('returns an OpenAI-style chat completion from the mock provider', async () => {
    const res = await chat(key.key, hello);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      object: 'chat.completion',
      model: 'mock-1',
      provider: 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Mock reply to: hello' }, finish_reason: 'stop' }],
    });
    expect(res.body.id).toMatch(/^chatcmpl-[0-9a-f]{32}$/);
    const u = res.body.usage;
    expect(u.total_tokens).toBe(u.prompt_tokens + u.completion_tokens);
    expect(res.headers['x-gateway-provider']).toBe('mock');
    expect(res.headers['x-gateway-latency-ms']).toMatch(/^\d+$/);
  });

  it('routes Gemini models through the Gemini adapter with the stored key', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'stored-gemini-key-123' });
    const res = await chat(key.key, { model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'Capital of France?' }], max_tokens: 20 });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('Paris');
    expect(res.body.usage).toEqual({ prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 });
    const [url, init] = geminiFetch.mock.calls[0];
    expect(url).toContain('/models/gemini-2.5-flash-lite:generateContent');
    expect(init.headers['x-goog-api-key']).toBe('stored-gemini-key-123');
  });

  it('503 provider_not_configured when the provider has no key', async () => {
    const res = await chat(key.key, { ...hello, model: 'gemini-2.5-flash-lite' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('provider_not_configured');
    expect(geminiFetch).not.toHaveBeenCalled();
  });

  it('400 unknown_model for models not in the catalog or not wired up', async () => {
    for (const model of ['gpt-9', 'gpt-oss-20b' /* groq: not wired until M7 */]) {
      const res = await chat(key.key, { ...hello, model });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('unknown_model');
    }
  });

  it.each([
    ['no messages', { model: 'mock-1', messages: [] }],
    ['no user message', { model: 'mock-1', messages: [{ role: 'system', content: 'x' }] }],
    ['bad role', { model: 'mock-1', messages: [{ role: 'tool', content: 'x' }] }],
    ['temperature too high', { ...hello, temperature: 5 }],
    ['max_tokens not an integer', { ...hello, max_tokens: 1.5 }],
    ['missing model', { messages: hello.messages }],
  ])('400 validation_error: %s', async (_, body) => {
    const res = await chat(key.key, body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('400 streaming_not_supported for stream: true (until M4)', async () => {
    const res = await chat(key.key, { ...hello, stream: true });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('streaming_not_supported');
  });

  it('401 without a key, 403 for a key without the chat scope', async () => {
    expect((await request(app).post('/v1/chat').send(hello)).status).toBe(401);
    await ApiKey.updateOne({ _id: key.id }, { scopes: [] });
    const res = await chat(key.key, hello);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('insufficient_scope');
  });

  it('turns provider failures into clean gateway errors', async () => {
    const failing = createApp({ checks: {}, providers: { mock: createMockProvider({ failWith: 'rate_limited' }) } });
    const res = await request(failing).post('/v1/chat').set('Authorization', `Bearer ${key.key}`).send(hello);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ code: 'provider_rate_limited', details: { provider: 'mock' } });
    expect(res.body.error.requestId).toBeTruthy();
  });
});

describe('GET /v1/models', () => {
  it('lists only models whose provider is wired up', async () => {
    const res = await request(app).get('/v1/models').set('Authorization', `Bearer ${key.key}`);
    expect(res.status).toBe(200);
    const ids = res.body.data.map((m) => m.id);
    expect(ids).toContain('mock-1');
    expect(ids).toContain('gemini-2.5-flash-lite');
    expect(ids).not.toContain('gpt-oss-20b');
  });
});
```

The full HTTP flow with a **fake Gemini** (`geminiFetch` returns a canned answer "Paris"):

- `createApp({ providers: { mock, gemini: createGeminiProvider({ fetchImpl: geminiFetch }) } })`: the dependency injection paying off: the real Gemini adapter code runs, only the network is fake.
- `beforeEach` creates a fresh project + key and clears the provider key cache and the fetch mock.
- Proves: the mock model returns a complete OpenAI-style answer; a Gemini model goes through the Gemini adapter **with the stored key**; no key → 503 `provider_not_configured`; unknown models → 400; invalid bodies → 400 (table of cases); `stream: true` → 400 for now; no key → 401, key without `chat` scope → 403; provider failures become clean gateway errors; `/v1/models` lists only wired-up models.

```bash
npm run test:run
```

---

## 7. Run it yourself

Add `ENCRYPTION_KEY` to `.env` (see section 2), restart `npm run dev`, and create a project and key as in Chapter 2.

```bash
# Which models can I use?
curl -s localhost:3000/v1/models -H "Authorization: Bearer $KEY"

# Chat with the free mock model
curl -s localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"mock-1","messages":[{"role":"user","content":"Hello gateway"}]}'
# {"id":"chatcmpl-…","object":"chat.completion","model":"mock-1","provider":"mock",
#  "choices":[{"index":0,"message":{"role":"assistant","content":"Mock reply to: Hello gateway"},"finish_reason":"stop"}],
#  "usage":{"prompt_tokens":4,"completion_tokens":8,"total_tokens":12}}

# Store your Gemini key encrypted (instead of putting it in .env)
curl -s -X PUT localhost:3000/admin/providers/gemini/key -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{"apiKey":"AIza...your key..."}'
# {"provider":"gemini","configured":true,"source":"database","hint":"…x9Q2",...}

# Real Gemini
curl -si localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"gemini-2.5-flash-lite","messages":[{"role":"system","content":"Answer in one word."},{"role":"user","content":"Capital of France?"}]}'
# X-Gateway-Provider: gemini
# X-Gateway-Latency-Ms: 612
# {..."content":"Paris"...}
```

Look at what's stored: `docker compose exec mongo mongosh llm_gateway --eval "db.providercredentials.find().toArray()"`: only `v1:...:...:...`.

Things to try: a wrong Gemini key → `502 provider_auth_error` (not 401); `"model":"gpt-5"` → `400 unknown_model`; set `PROVIDER_TIMEOUT_MS=1000` and ask for a long essay → `504 provider_timeout`.

---

## 8. Commits

```text
feat(crypto): add AES-256-GCM helpers and ENCRYPTION_KEY config for provider secrets
feat(providers): add adapter contract, provider error kinds, model catalog and mock provider
feat(providers): add Gemini adapter with request mapping, timeouts and error translation
feat(admin): store provider API keys encrypted at rest with masked admin endpoints
feat(chat): add POST /v1/chat (OpenAI-style) and GET /v1/models with provider registry
fix(errors): log stack traces only for unexpected errors, not deliberate 5xx AppErrors
```

**Next:** [Chapter 4 · M3: Usage and cost](04-M3-usage-and-cost.md)
