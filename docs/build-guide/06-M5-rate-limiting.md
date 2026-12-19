# Chapter 6 · M5: Rate Limiting with Redis and Lua

> **Goal:** each project gets two limits: **requests per minute** (RPM) and **LLM tokens per minute** (TPM). Over the limit → `429 Too Many Requests` with a `Retry-After` header. The counters live in **Redis**, so the limits hold across **all** gateway instances, and each check runs as a **Lua script** inside Redis, so it's **atomic** (no race conditions). Bonus: failed API-key attempts are throttled **per IP**.
>
> **Code at the end of this chapter = commit `21f457f`.** Concepts and videos: [`docs/milestones/M5-rate-limiting.md`](../milestones/M5-rate-limiting.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Config and project limits](#2-config-and-per-project-limits) · [3. The Lua token bucket](#3-the-token-bucket-in-lua) · [4. The limiter service](#4-the-limiter-service) · [5. Middleware](#5-the-ratelimit-middleware) · [6. Failed-auth throttling](#6-throttling-failed-api-key-attempts) · [7. Wiring](#7-wiring) · [8. Tests](#8-tests) · [9. Run it](#9-run-it-yourself) · [10. Commits](#10-commits)

---

## 1. What we are building and why

Without limits, one buggy client in an infinite loop can send 10,000 requests a minute: it burns the provider quota (so **every** app gets 429s from Gemini), costs money, and slows everyone down. Rate limits give each project a fair, predictable share.

### Choosing an algorithm

| Algorithm | How it works | Problem |
|---|---|---|
| Fixed window | count requests per calendar minute (`10:01`, `10:02`), reset at :00 | **Bursts at the boundary:** 60 requests at 10:01:59 + 60 at 10:02:00 = 120 in 2 seconds, all "within the limit". |
| Sliding window log | store a timestamp per request, count those in the last 60 s | Exact, but stores one entry per request: memory heavy. |
| Sliding window counter | weighted mix of the current and previous window | Good approximation, a bit more math. |
| **Token bucket (ours)** | a bucket holds up to N tokens, refills continuously at N/60 per second; each request takes one | Smooth, allows short bursts up to N, stores just **2 numbers** per bucket. Used by AWS, Stripe, OpenAI. |
| Leaky bucket | requests queue and drain at a fixed rate | Smooths output but adds queueing delay. |

```mermaid
flowchart LR
  R[refill: N/60 tokens per second<br/>continuously] --> B[(bucket<br/>max N tokens)]
  B -->|request takes 1 token| OK[allowed]
  B -.->|bucket empty| NO[429 + Retry-After:<br/>time until 1 token refills]
```

### Why Redis, and why Lua?

- **Why not a counter in Node's memory?** With 3 gateway instances behind a load balancer, each would allow the full limit: 3× the real limit. Redis is **shared** by all instances.
- **Why Lua?** The naive approach from Node is: `GET` the bucket → compute in JS → `SET` the bucket. Between the GET and the SET, another instance can do the same GET. Both see "1 token left", both allow, the limit is broken. This is a **race condition** (read-modify-write). Redis runs a Lua script **as one atomic step**: no other command can run in the middle. *Alternatives:* `MULTI/EXEC` transactions with `WATCH` (optimistic locking; retries on conflict, more complex), or the `redis-cell` module (not available on hosted Redis like Upstash).

### Request limits vs token limits: pre-paid vs post-paid

- **Requests:** we know a request costs 1 **before** running it. Take 1 token up front (**pre-paid**).
- **LLM tokens:** we don't know how many tokens an answer uses **until it's done**. So the TPM bucket is **post-paid**: a request may start as long as the bucket isn't in debt; after the response we charge the **actual** tokens, which may push it **below zero** (debt). New requests are then blocked until it refills. This is how real LLM APIs implement token limits.

```mermaid
sequenceDiagram
  participant M as rateLimit middleware
  participant R as Redis (Lua)
  participant H as handler
  M->>R: req bucket: need 1, take 1
  R-->>M: allowed, 59 left
  M->>R: tok bucket: need 1, take 0 (just check it's not in debt)
  R-->>M: allowed, 100000 left
  M->>H: next()
  H-->>M: response done, res.locals.usage = 1,200 tokens
  Note over M: on res 'close'
  M->>R: tok bucket: need -∞ (always allow), take 1200
  R-->>M: 98800 left (could go negative)
```

---

## 2. Config and per-project limits

**`src/config/config.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -8,4 +8,7 @@ import 'dotenv/config';
 import { z } from 'zod';
 
+// "true"/"false" strings → booleans. (z.coerce.boolean would turn "false" into true!)
+const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
+
 // An empty value (e.g. "GEMINI_API_KEY=" in .env) means "not set".
 const optionalSecret = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());
@@ -37,4 +40,16 @@ const envSchema = z.object({
   // Usage logs older than this are deleted automatically (TTL index).
   USAGE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
+  // Default rate limits for projects that don't set their own.
+  DEFAULT_RPM: z.coerce.number().int().min(1).default(60),
+  DEFAULT_TPM: z.coerce.number().int().min(1).default(100_000),
+  // If Redis is down: true = let requests through (availability first),
+  // false = reject with 503 (strict). See docs/DECISIONS.md.
+  RATE_LIMIT_FAIL_OPEN: bool.default('true'),
+  // Failed API-key attempts allowed per IP per minute before 429.
+  AUTH_FAIL_PER_MINUTE: z.coerce.number().int().min(1).default(30),
+  // Number of reverse proxies in front of the app (Render/Heroku: 1). Needed
+  // so req.ip is the real client IP from X-Forwarded-For, not the proxy's.
+  // Never set it higher than the real number: clients could then spoof their IP.
+  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
 });
 
```

- `const bool = z.enum(['true', 'false']).transform((v) => v === 'true')`: the comment points out a famous trap: `z.coerce.boolean()` uses JavaScript's `Boolean("false")`, which is **`true`** (any non-empty string is truthy). So we accept exactly `"true"`/`"false"` and convert ourselves.
- `DEFAULT_RPM` (60), `DEFAULT_TPM` (100,000): for projects without their own limits.
- `RATE_LIMIT_FAIL_OPEN`: what to do when **Redis is down** (section 5).
- `AUTH_FAIL_PER_MINUTE`: wrong-key attempts allowed per IP (section 6).
- `TRUST_PROXY`: the number of proxies in front of us. Explained in section 7.

**`.env.example`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -38,2 +38,12 @@ PROVIDER_TIMEOUT_MS=30000
 # Usage logs older than this many days are deleted automatically.
 USAGE_RETENTION_DAYS=90
+
+# Default rate limits (per project, per minute) when a project sets none.
+DEFAULT_RPM=60
+DEFAULT_TPM=100000
+# If Redis is down: true = allow requests (availability), false = reject with 503.
+RATE_LIMIT_FAIL_OPEN=true
+# Failed API-key attempts per IP per minute before 429.
+AUTH_FAIL_PER_MINUTE=30
+# Number of reverse proxies in front of the app (Render: 1, local: 0).
+TRUST_PROXY=0
```

**`src/models/Project.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -13,4 +13,9 @@ const projectSchema = new mongoose.Schema(
     // Disabling a project instantly blocks ALL its keys without revoking them one by one.
     status: { type: String, enum: PROJECT_STATUSES, default: 'active' },
+    // Per-project rate limits. null = use the server defaults (DEFAULT_RPM/TPM).
+    limits: {
+      requestsPerMinute: { type: Number, min: 1, max: 1_000_000, default: null },
+      tokensPerMinute: { type: Number, min: 1, max: 1_000_000_000, default: null },
+    },
   },
   { timestamps: true }, // adds createdAt + updatedAt automatically
```

- `limits.requestsPerMinute` / `tokensPerMinute`: `default: null` = "use the server defaults". Storing `null` instead of copying `60` into every project means changing `DEFAULT_RPM` later affects all projects that never set their own.

**`src/schemas/admin.schemas.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -8,7 +8,16 @@ import { KEYED_PROVIDERS } from '../models/ProviderCredential.js';
 const name = z.string().trim().min(1).max(100);
 
+// null resets a limit to the server default.
+const limits = z
+  .object({
+    requestsPerMinute: z.number().int().min(1).max(1_000_000).nullable().optional(),
+    tokensPerMinute: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
+  })
+  .strict(); // typo'd limit names are an error, not silently ignored
+
 export const createProjectBody = z.object({
   name,
   description: z.string().trim().max(500).optional(),
+  limits: limits.optional(),
 });
 
@@ -18,4 +27,5 @@ export const updateProjectBody = z
     description: z.string().trim().max(500).optional(),
     status: z.enum(PROJECT_STATUSES).optional(),
+    limits: limits.optional(),
   })
   .refine((b) => Object.keys(b).length > 0, { message: 'provide at least one field to update' });
```

- `.nullable().optional()`: the field may be missing (don't change it), a number (set it), or `null` (reset to default).
- `.strict()`: here we **reject** unknown fields instead of stripping them. An admin typing `{ "rpm": 10 }` should get a 400, not a silent "OK" that changed nothing.

**`src/services/projects.service.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -3,4 +3,5 @@
 import { Project } from '../models/Project.js';
 import { AppError } from '../lib/errors.js';
+import config from '../config/config.js';
 
 const DUPLICATE_KEY = 11000; // MongoDB error code for a unique-index violation
@@ -13,4 +14,5 @@ export function toPublicProject(p) {
     description: p.description,
     status: p.status,
+    limits: effectiveLimits(p),
     createdAt: p.createdAt,
     updatedAt: p.updatedAt,
@@ -18,4 +20,24 @@ export function toPublicProject(p) {
 }
 
+/** The limits that actually apply: the project's own, or the server defaults. */
+export function effectiveLimits(p) {
+  return {
+    requestsPerMinute: p.limits?.requestsPerMinute ?? config.DEFAULT_RPM,
+    tokensPerMinute: p.limits?.tokensPerMinute ?? config.DEFAULT_TPM,
+  };
+}
+
+/**
+ * { limits: { tokensPerMinute: 5 } } → { 'limits.tokensPerMinute': 5 }
+ * Without this, updating ONE limit would replace the whole `limits` object and
+ * silently reset the other one.
+ */
+function toDottedUpdate(changes) {
+  const { limits, ...rest } = changes;
+  const out = { ...rest };
+  for (const [k, v] of Object.entries(limits ?? {})) out[`limits.${k}`] = v;
+  return out;
+}
+
 function rethrowDuplicate(err) {
   if (err?.code === DUPLICATE_KEY) {
@@ -48,5 +70,5 @@ export async function getProject(id) {
 
 export async function updateProject(id, changes) {
-  const project = await Project.findByIdAndUpdate(id, changes, {
+  const project = await Project.findByIdAndUpdate(id, toDottedUpdate(changes), {
     returnDocument: 'after', // return the updated document, not the old one
     runValidators: true, // apply the schema rules to updates too
```

- `effectiveLimits(p)`: `p.limits?.requestsPerMinute ?? config.DEFAULT_RPM`: the project's own value, or the default. Used in API responses **and** in `req.auth`.
- **`toDottedUpdate(changes)`: a subtle MongoDB bug, prevented.** If you update with `{ limits: { tokensPerMinute: 9000 } }`, MongoDB **replaces the whole `limits` object**, so `requestsPerMinute` is silently wiped. Using **dot notation**, `{ 'limits.tokensPerMinute': 9000 }`, updates only that one field. The function converts the nested object into dotted keys.

---

## 3. The token bucket in Lua

Create the folder `src/lib/lua/`.

**`src/lib/lua/tokenBucket.lua`**

```lua
-- Token bucket, executed ATOMICALLY inside Redis.
--
-- A bucket holds up to `capacity` tokens and refills continuously at
-- `refill_per_sec`. A request is allowed if the bucket holds at least
-- `required` tokens; then `cost` tokens are removed.
--
-- Why Lua? Read-modify-write from Node (GET, compute, SET) has a race: two
-- gateway instances can both read "1 token left" and both allow a request.
-- Redis runs a script as ONE atomic step: no other command runs in between.
--
-- KEYS[1]  bucket key (a hash with fields `tokens` and `ts`)
-- ARGV[1]  capacity        (max tokens, e.g. requests per minute)
-- ARGV[2]  refill_per_sec  (capacity / 60 for "per minute" limits)
-- ARGV[3]  required        (tokens that must be available to allow)
-- ARGV[4]  cost            (tokens to remove when allowed; may exceed what's
--                           available, letting the bucket go into DEBT, used to
--                           charge actual LLM tokens after a response)
--
-- Returns { allowed (1/0), tokens_left (floored), retry_after_ms }

local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_sec = tonumber(ARGV[2])
local required = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

-- Use Redis' clock, not each app server's: servers' clocks can disagree.
local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local state = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil then
  tokens = capacity -- a new bucket starts full
  ts = now_ms
end

-- Refill for the time that passed since the last update (never above capacity).
local elapsed = math.max(0, now_ms - ts)
tokens = math.min(capacity, tokens + elapsed * refill_per_sec / 1000)

local allowed = 0
local retry_after_ms = 0
if tokens >= required then
  allowed = 1
  tokens = tokens - cost
else
  retry_after_ms = math.ceil((required - tokens) * 1000 / refill_per_sec)
end

redis.call('HSET', key, 'tokens', tokens, 'ts', now_ms)
-- Forget idle buckets: after this long the bucket would be full again anyway
-- (including paying off any debt), so deleting it changes nothing.
local refill_ms = math.ceil((capacity - tokens) * 1000 / refill_per_sec)
redis.call('PEXPIRE', key, refill_ms + 1000)

return { allowed, math.floor(tokens), retry_after_ms }
```

**Lua in 30 seconds:** `local x = 1` declares a variable; `--` starts a comment; `tonumber()` converts strings; arrays start at **1**, not 0; `redis.call('CMD', ...)` runs a Redis command from inside the script. Scripts receive **`KEYS`** (the Redis keys they touch) and **`ARGV`** (other arguments), always as strings.

Line by line:

- Inputs: `KEYS[1]` = the bucket's key, e.g. `rl:req:<projectId>`. `ARGV`: `capacity` (e.g. 60), `refill_per_sec` (60/60 = 1 per second), `required` (tokens that must be present to allow), `cost` (tokens to remove if allowed).
  - Why separate `required` and `cost`? It lets one script do three jobs: normal take (`required 1, cost 1`), "check only" (`required 1, cost 0`), and post-paid charge (`required -huge, cost N`: always allowed, may go into debt).
- **`redis.call('TIME')`: use Redis's clock**, not the app server's. Different servers' clocks can be seconds apart; if each used its own `Date.now()`, buckets would refill wrongly. `TIME` returns `[seconds, microseconds]`; we convert to milliseconds.
- `HMGET key tokens ts`: the bucket is a Redis **hash** with two fields: current `tokens` and the time `ts` of the last update.
- `if tokens == nil then tokens = capacity; ts = now_ms end`: a **new** bucket starts **full**.
- **Lazy refill:** we never run a timer to refill buckets. Instead, on each request we compute how much **would** have refilled since `ts`: `elapsed * refill_per_sec / 1000`, capped at `capacity`. This is why a token bucket needs only 2 stored numbers.
- `if tokens >= required then allowed = 1; tokens = tokens - cost`.
- else `retry_after_ms = ceil((required - tokens) * 1000 / refill_per_sec)`: how long until enough tokens refill. Goes into the `Retry-After` header, so clients know exactly when to retry instead of hammering us.
- `HSET` saves the new state.
- **`PEXPIRE`: cleanup for free.** An idle bucket refills to full after `(capacity - tokens) / refill_rate`. A full bucket and a missing bucket behave identically (a missing one starts full). So after that time (+1 s margin), the key can expire: Redis deletes it automatically. Inactive projects use no memory.
- `return { allowed, math.floor(tokens), retry_after_ms }`: Redis converts Lua numbers to integers anyway, so we floor explicitly.

---

## 4. The limiter service

**`src/services/rateLimiter.js`**

```js
// Rate limiting with Redis token buckets.
//
// Two limits per project, both "per minute":
//   requests  (RPM): every request costs 1 before it runs.
//   tokens    (TPM): LLM tokens aren't known until the answer is done, so this
//                    bucket is "post-paid": a request may start while the bucket
//                    is positive, and the ACTUAL tokens are charged afterwards
//                    (possibly pushing it into debt, which blocks new requests
//                    until it refills). This is how large APIs do token limits.
//
// Redis is shared by every gateway instance, so limits hold across a cluster.
import { readFileSync } from 'node:fs';

const LUA = readFileSync(new URL('../lib/lua/tokenBucket.lua', import.meta.url), 'utf8');

/**
 * @param {import('ioredis').Redis} redis
 * @param {object} [opts]
 * @param {string} [opts.prefix]  key namespace (tests use their own)
 */
export function createRateLimiter(redis, { prefix = 'rl:' } = {}) {
  prefix ??= 'rl:';
  // defineCommand sends the script once and then calls it by its SHA1
  // (EVALSHA), so the script body isn't re-sent on every request.
  if (!redis.tokenBucket) redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: LUA });

  async function bucket(key, perMinute, required, cost) {
    const [allowed, remaining, retryAfterMs] = await redis.tokenBucket(
      prefix + key,
      perMinute,
      perMinute / 60,
      required,
      cost,
    );
    return { allowed: allowed === 1, limit: perMinute, remaining: Math.max(0, remaining), retryAfterMs };
  }

  return {
    /** Before a request: take 1 request token; require the token bucket not to be in debt. */
    async check(projectId, { rpm, tpm }) {
      const requests = await bucket(`req:${projectId}`, rpm, 1, 1);
      if (!requests.allowed) return { allowed: false, reason: 'requests', requests };
      const tokens = await bucket(`tok:${projectId}`, tpm, 1, 0);
      if (!tokens.allowed) return { allowed: false, reason: 'tokens', requests, tokens };
      return { allowed: true, requests, tokens };
    },

    /** After a request: charge the LLM tokens it actually used (may go into debt). */
    async charge(projectId, { tpm }, usedTokens) {
      if (usedTokens > 0) await bucket(`tok:${projectId}`, tpm, -1e15, usedTokens); // required = "always allow"
    },

    /** Generic single bucket (used for failed-auth throttling). */
    take: (key, perMinute) => bucket(key, perMinute, 1, 1),
    /** Would a request be allowed? (needs 1 token, removes none) */
    peek: (key, perMinute) => bucket(key, perMinute, 1, 0),
  };
}
```

- `readFileSync(new URL('../lib/lua/tokenBucket.lua', import.meta.url), 'utf8')`: reads the script **once** at startup. `import.meta.url` is this module's own location (ESM has no `__dirname`), so the path works no matter which folder you start Node from.
- `createRateLimiter(redis, { prefix = 'rl:' })`: injected Redis client; tests use their own key prefix.
- `redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: LUA })`: an ioredis feature. It adds a method `redis.tokenBucket(key, ...args)`. Under the hood it uses **`EVALSHA`**: the script is sent to Redis **once**, Redis remembers it by its SHA1 hash, and later calls send only the hash (not the whole script text) on every request. If Redis restarts and forgets it, ioredis resends it automatically.
- `bucket(key, perMinute, required, cost)`: calls the script with `refill = perMinute / 60`; returns `{ allowed, limit, remaining (never shown negative), retryAfterMs }`.
- `check(projectId, { rpm, tpm })`, **before** a request:
  1. requests bucket: need 1, take 1;
  2. tokens bucket: need 1, take **0** (just "is it in debt?").
  Returns which limit failed (`reason`). (Note: if the token check fails, the request token was already taken. A refused request still counts against RPM, which is fine and common.)
- `charge(projectId, { tpm }, usedTokens)`, **after** a request: `required = -1e15` means "always allowed"; `cost = usedTokens` can push the bucket negative.
- `take` / `peek`: generic single-bucket helpers used by failed-auth throttling.

---

## 5. The `rateLimit` middleware

**`src/middleware/rateLimit.js`**

```js
// Enforces each project's requests-per-minute and tokens-per-minute limits.
//
// Response headers (same names OpenAI uses, so clients can back off politely):
//   X-RateLimit-Limit-Requests / X-RateLimit-Remaining-Requests
//   X-RateLimit-Limit-Tokens   / X-RateLimit-Remaining-Tokens
//   Retry-After: <seconds>      (only on 429)
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * @param {ReturnType<import('../services/rateLimiter.js').createRateLimiter> | null} limiter
 * @param {{ failOpen: boolean }} opts
 */
export function rateLimit(limiter, { failOpen }) {
  return async (req, res, next) => {
    if (!limiter) return next(); // no Redis configured (e.g. some tests): limits off

    const { projectId, limits } = req.auth;
    const l = { rpm: limits.requestsPerMinute, tpm: limits.tokensPerMinute };

    let result;
    try {
      result = await limiter.check(projectId, l);
    } catch (err) {
      // Redis is down. Fail OPEN = keep serving without limits (availability);
      // fail CLOSED = refuse everything (strictness). Configurable.
      logger.warn('rate limiter unavailable', { name: err.name, failOpen });
      if (failOpen) return next();
      throw new AppError(503, 'rate_limiter_unavailable', 'Rate limiting is temporarily unavailable');
    }

    res.set('X-RateLimit-Limit-Requests', String(l.rpm));
    res.set('X-RateLimit-Remaining-Requests', String(result.requests.remaining));
    if (result.tokens) {
      res.set('X-RateLimit-Limit-Tokens', String(l.tpm));
      res.set('X-RateLimit-Remaining-Tokens', String(result.tokens.remaining));
    }

    if (!result.allowed) {
      const b = result[result.reason];
      res.set('Retry-After', String(Math.max(1, Math.ceil(b.retryAfterMs / 1000))));
      throw new AppError(429, 'rate_limited', `Rate limit exceeded (${result.reason} per minute)`, {
        limit: result.reason,
        retryAfterMs: b.retryAfterMs,
      });
    }

    // After the response (success, error, stream or disconnect), charge the
    // tokens the request really used against the tokens-per-minute bucket.
    res.once('close', () => {
      const u = res.locals.usage;
      if (!u) return;
      limiter
        .charge(projectId, l, u.promptTokens + u.completionTokens)
        .catch((err) => logger.warn('rate limit charge failed', { name: err.name }));
    });
    next();
  };
}
```

- `if (!limiter) return next()`: no Redis configured (some tests) → limits off.
- `const { projectId, limits } = req.auth`: `authKey` now puts the project's effective limits on `req.auth` (section 6), so **no extra database read** is needed here.
- **Redis down: fail open or fail closed?**
  - **Fail open** (`RATE_LIMIT_FAIL_OPEN=true`, the default): keep serving **without** limits. Availability first: a Redis outage shouldn't take down chat for everyone.
  - **Fail closed** (`false`): refuse everything with `503 rate_limiter_unavailable`. Strictness first: right when limits protect something critical (e.g. a hard spending cap).
  - There's no universally right answer; it's a business decision, so it's configurable. Great interview topic.
- **Headers on every response**, named like OpenAI's, so client libraries already understand them: `X-RateLimit-Limit-Requests`, `X-RateLimit-Remaining-Requests`, and the same for tokens. Clients can slow down **before** hitting the limit.
- Not allowed → `Retry-After: <seconds>` (at least 1, rounded up) and `429 rate_limited` with `details: { limit: 'requests' | 'tokens', retryAfterMs }`.
- **The post-paid charge:** `res.once('close', ...)`: after the response (success, error, stream or disconnect), charge `promptTokens + completionTokens` from `res.locals.usage`. Fire-and-forget with `.catch`: a failed charge is logged, never thrown (the response is already gone).

---

## 6. Throttling failed API-key attempts

**`src/middleware/authKey.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -6,8 +6,49 @@
 // 403 = "I know who you are, but you can't do this": the key lacks a scope.
 import { AppError } from '../lib/errors.js';
+import { logger } from '../lib/logger.js';
 import { getBearerToken } from '../lib/bearer.js';
 import { authenticateKey } from '../services/apiKeys.service.js';
+import { effectiveLimits } from '../services/projects.service.js';
 
-export async function authKey(req, res, next) {
+/**
+ * Builds the auth middleware. With a rate limiter it also THROTTLES FAILED
+ * ATTEMPTS per client IP: after `authFailPerMinute` wrong keys, that IP gets
+ * 429 before we even look at the database. Brute-forcing a 256-bit key is
+ * hopeless anyway, but this stops scanners from hammering Mongo.
+ */
+export function createAuthKey({ limiter = null, authFailPerMinute = 30 } = {}) {
+  const failKey = (req) => `authfail:${req.ip}`;
+
+  async function throttled(req, res) {
+    if (!limiter) return false;
+    try {
+      const r = await limiter.peek(failKey(req), authFailPerMinute);
+      if (r.allowed) return false;
+      res.set('Retry-After', String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
+      return true;
+    } catch {
+      return false; // Redis down: don't lock everyone out over a defence-in-depth check
+    }
+  }
+
+  function recordFailure(req) {
+    limiter?.take(failKey(req), authFailPerMinute).catch((err) => logger.warn('auth-fail counter failed', { name: err.name }));
+  }
+
+  return async function authKey(req, res, next) {
+    if (await throttled(req, res)) {
+      throw new AppError(429, 'too_many_auth_failures', 'Too many invalid API key attempts; try again later');
+    }
+    try {
+      await authenticate(req, res);
+    } catch (err) {
+      if (err instanceof AppError && err.status === 401) recordFailure(req);
+      throw err;
+    }
+    next();
+  };
+}
+
+async function authenticate(req, res) {
   const token = getBearerToken(req);
   if (!token) {
@@ -26,4 +67,5 @@ export async function authKey(req, res, next) {
       projectId: String(project._id),
       projectName: project.name,
+      limits: effectiveLimits(project),
     };
   } catch (err) {
@@ -33,7 +75,9 @@ export async function authKey(req, res, next) {
     throw err;
   }
-  next();
 }
 
+/** Auth without failure throttling (no Redis). */
+export const authKey = createAuthKey();
+
 /** Route guard: requireScope('chat') → 403 unless the key has that scope. */
 export function requireScope(scope) {
```

**Why?** Guessing a 256-bit key is hopeless, so this isn't about brute force. It's about **scanners**: bots that spray random keys at every API they find. Each attempt costs us a hash + a MongoDB query. After `AUTH_FAIL_PER_MINUTE` failures from one IP, that IP gets `429` **before** we touch the database.

- `authKey` becomes a **factory**, `createAuthKey({ limiter, authFailPerMinute })`, because it now needs the limiter. The old `authKey` export stays (created with no limiter) so existing code and tests keep working.
- `failKey(req)` = `authfail:<ip>`: one bucket per client IP.
- `throttled(req, res)`: **`peek`**, not `take`: checking must not consume anything; only **failures** consume. If the bucket is empty → set `Retry-After` and return true. If Redis is down → `false`: we don't lock everyone out because a **defence-in-depth** check (an extra layer, not the main protection) is unavailable.
- `recordFailure(req)`: `take` one token, fire-and-forget.
- The new `authKey` function: throttled? → `429 too_many_auth_failures`. Then authenticate; on a **401** only, record a failure. Successful requests never count.
- `authenticate(req, res)`: the old body, now a helper. One addition: **`limits: effectiveLimits(project)`** on `req.auth`.

---

## 7. Wiring

**`src/app.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -13,5 +13,6 @@ import { v1Router } from './routes/v1.routes.js';
 import config from './config/config.js';
 import { isMongoReady } from './config/db.js';
-import { isRedisReady } from './config/redis.js';
+import { isRedisReady, getRedis } from './config/redis.js';
+import { createRateLimiter } from './services/rateLimiter.js';
 import { createProviders } from './providers/index.js';
 import { createUsageRecorder } from './services/usageRecorder.js';
@@ -23,6 +24,13 @@ export function createApp({
   providers = createProviders(),
   usageRecorder = createUsageRecorder({ model: UsageLog }),
+  redis = getRedis(),
+  rateLimitOptions = { failOpen: config.RATE_LIMIT_FAIL_OPEN, authFailPerMinute: config.AUTH_FAIL_PER_MINUTE },
+  trustProxy = config.TRUST_PROXY,
 } = {}) {
   const app = express();
+  // Behind N proxies, take the client IP from X-Forwarded-For (used for
+  // failed-auth throttling). 0 = no proxy: use the socket address.
+  app.set('trust proxy', trustProxy);
+  const limiter = redis ? createRateLimiter(redis, { prefix: rateLimitOptions.prefix }) : null;
   // server.js flushes this on shutdown.
   app.locals.usageRecorder = usageRecorder;
@@ -38,5 +46,5 @@ export function createApp({
   app.use(healthRouter(checks));
   app.use('/admin', adminRouter({ adminKey }));
-  app.use('/v1', v1Router({ providers, usageRecorder }));
+  app.use('/v1', v1Router({ providers, usageRecorder, limiter, rateLimitOptions }));
 
   app.use(notFound);
```

- `redis = getRedis()`: the shared client from `config/redis.js`. Tests pass their own (or `null`).
- `rateLimitOptions`: fail-open and the auth-fail limit; tests also pass a `prefix`.
- **`app.set('trust proxy', trustProxy)`**: when deployed on Render, requests arrive through Render's proxy, so the TCP connection comes from the **proxy's** IP. The real client IP is in the `X-Forwarded-For` header, which the proxy adds. `trust proxy = 1` tells Express "trust exactly one proxy hop", so `req.ip` becomes the real client's IP. **Never set it higher than the real number of proxies:** a client could send its own fake `X-Forwarded-For` and pick any IP, escaping the per-IP throttle. Locally there's no proxy, so `0`.
- `const limiter = redis ? createRateLimiter(...) : null`.

**`src/routes/v1.routes.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -1,5 +1,6 @@
 // Client-facing API. Every route needs a valid project API key.
 import { Router } from 'express';
-import { authKey, requireScope } from '../middleware/authKey.js';
+import { createAuthKey, requireScope } from '../middleware/authKey.js';
+import { rateLimit } from '../middleware/rateLimit.js';
 import { validate } from '../middleware/validate.js';
 import { chatBody } from '../schemas/chat.schemas.js';
@@ -24,7 +25,7 @@ function clientGoneSignal(res) {
 }
 
-export function v1Router({ providers, usageRecorder }) {
+export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions }) {
   const router = Router();
-  router.use(authKey);
+  router.use(createAuthKey({ limiter, authFailPerMinute: rateLimitOptions.authFailPerMinute }));
 
   // "Who am I?": lets a client check its key works, without spending tokens.
@@ -49,25 +50,33 @@ export function v1Router({ providers, usageRecorder }) {
 
   // trackUsage goes BEFORE validation so even rejected requests are logged.
-  router.post('/chat', trackUsage(usageRecorder), requireScope('chat'), validate({ body: chatBody }), async (req, res) => {
-    const body = req.valid.body;
-    const signal = clientGoneSignal(res);
-    if (body.stream) return handleChatStream(req, res, { providers, body, signal });
+  // Order: log everything → check permission → check limits → validate → run.
+  router.post(
+    '/chat',
+    trackUsage(usageRecorder),
+    requireScope('chat'),
+    rateLimit(limiter, { failOpen: rateLimitOptions.failOpen }),
+    validate({ body: chatBody }),
+    async (req, res) => {
+      const body = req.valid.body;
+      const signal = clientGoneSignal(res);
+      if (body.stream) return handleChatStream(req, res, { providers, body, signal });
 
-    const out = await runChat({
-      providers,
-      body,
-      signal,
-      requestId: req.id,
-      onResolved: (m) => {
-        res.locals.model = m.id;
-        res.locals.provider = m.provider;
-      },
-    });
-    res.locals.usage = out.result.usage; // for the usage tracker
-    res.set('X-Gateway-Provider', out.model.provider);
-    res.set('X-Gateway-Cost-Usd', nanoToUsd(costNanoUsd(out.model.price, out.result.usage)).toFixed(9));
-    res.set('X-Gateway-Latency-Ms', String(out.latencyMs));
-    res.json(toChatCompletion(out));
-  });
+      const out = await runChat({
+        providers,
+        body,
+        signal,
+        requestId: req.id,
+        onResolved: (m) => {
+          res.locals.model = m.id;
+          res.locals.provider = m.provider;
+        },
+      });
+      res.locals.usage = out.result.usage; // for the usage tracker
+      res.set('X-Gateway-Provider', out.model.provider);
+      res.set('X-Gateway-Cost-Usd', nanoToUsd(costNanoUsd(out.model.price, out.result.usage)).toFixed(9));
+      res.set('X-Gateway-Latency-Ms', String(out.latencyMs));
+      res.json(toChatCompletion(out));
+    },
+  );
 
   return router;
```

- `router.use(createAuthKey({ limiter, authFailPerMinute }))`.
- **Middleware order on `/chat`:** `trackUsage → requireScope → rateLimit → validate → handler`. Why this order?
  - `trackUsage` first: even 429s are logged.
  - `requireScope` before `rateLimit`: a key without permission shouldn't consume the project's quota.
  - `rateLimit` **before** `validate`: an abusive client sending thousands of **invalid** requests must be limited too. If validation came first, invalid requests would be free and unlimited.

---

## 8. Tests

From here on, tests also need **Redis** (`docker compose up -d`).

**`tests/helpers/redis.js`**

```js
// Real Redis for rate-limit tests. Each test file gets its own random key
// prefix under "test:", and cleanup deletes ONLY those keys (never FLUSHDB),
// so a developer's own Redis data is never touched.
import Redis from 'ioredis';
import crypto from 'node:crypto';

export function connectTestRedis() {
  const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 });
  const prefix = `test:${crypto.randomBytes(4).toString('hex')}:`;
  return { redis, prefix };
}

export async function clearTestRedis(redis, prefix) {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200);
    if (keys.length) await redis.del(...keys);
    cursor = next;
  } while (cursor !== '0');
}
```

- Each test file gets a **random key prefix** like `test:9f2a1c3b:`. Cleanup **only** deletes keys with that prefix using `SCAN` (iterates keys in pages without blocking Redis; `KEYS *` would block it). **Never `FLUSHDB`**: that would wipe all data in the database, including a developer's own.

The limiter tests. **Note:** the version of the "refills continuously over time" test committed at M5 was **timing-sensitive** (it drained the bucket with 650 parallel requests and assumed little refilled meanwhile; on a slow machine it sometimes failed). It was rewritten in M7 to be reliable. Here is the **fixed version** to use now:

**`tests/rateLimiter.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRateLimiter } from '../src/services/rateLimiter.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const { redis, prefix } = connectTestRedis();
const limiter = createRateLimiter(redis, { prefix });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeAll(() => redis.ping());
beforeEach(() => clearTestRedis(redis, prefix));
afterAll(async () => {
  await clearTestRedis(redis, prefix);
  redis.disconnect();
});

describe('token bucket (Redis + Lua)', () => {
  it('allows `capacity` requests, then refuses with a retry hint', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await limiter.take('b1', 5);
      expect(r.allowed).toBe(true);
      expect(r.remaining).toBe(4 - i);
    }
    const denied = await limiter.take('b1', 5);
    expect(denied.allowed).toBe(false);
    // 5/min = 1 token every 12 s
    expect(denied.retryAfterMs).toBeGreaterThan(11_000);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(12_000);
  });

  it('refills continuously over time', async () => {
    // 600/min = 10 per second. Take tokens until the first refusal...
    let denied = null;
    for (let i = 0; i < 2000 && !denied; i++) {
      const r = await limiter.take('b2', 600);
      if (!r.allowed) denied = r;
    }
    expect(denied).not.toBeNull();
    expect(denied.retryAfterMs).toBeLessThanOrEqual(100); // next token within 0.1 s
    // ...then wait: tokens come back continuously.
    await sleep(250);
    expect((await limiter.take('b2', 600)).allowed).toBe(true);
  });

  it('is atomic: 100 concurrent requests against a limit of 50 → exactly 50 allowed', async () => {
    const results = await Promise.all(Array.from({ length: 100 }, () => limiter.take('race', 50)));
    expect(results.filter((r) => r.allowed)).toHaveLength(50);
  });

  it('sets an expiry so idle buckets disappear', async () => {
    await limiter.take('ttl', 60);
    const ttl = await redis.pttl(`${prefix}ttl`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(2000); // 1 token missing at 1/s, + 1 s margin
  });
});

describe('project limits (RPM + post-paid TPM)', () => {
  const limits = { rpm: 100, tpm: 1000 };

  it('check() passes while both buckets have room', async () => {
    const r = await limiter.check('p1', limits);
    expect(r).toMatchObject({ allowed: true, requests: { limit: 100, remaining: 99 }, tokens: { limit: 1000, remaining: 1000 } });
  });

  it('charging actual tokens can push the token bucket into debt, which blocks new requests', async () => {
    await limiter.charge('p2', limits, 1500); // one huge answer: 500 tokens of debt
    const r = await limiter.check('p2', limits);
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('tokens');
    expect(r.tokens.remaining).toBe(0);
    // Needs to refill 500 + 1 tokens at 1000/60 per second ≈ 30 s
    expect(r.tokens.retryAfterMs).toBeGreaterThan(29_000);
    expect(r.tokens.retryAfterMs).toBeLessThan(31_000);
  });

  it('request limit applies independently', async () => {
    for (let i = 0; i < 3; i++) expect((await limiter.check('p3', { rpm: 3, tpm: 1000 })).allowed).toBe(true);
    const r = await limiter.check('p3', { rpm: 3, tpm: 1000 });
    expect(r).toMatchObject({ allowed: false, reason: 'requests' });
  });

  it('limits are per project', async () => {
    await limiter.charge('noisy', limits, 5000);
    expect((await limiter.check('noisy', limits)).allowed).toBe(false);
    expect((await limiter.check('quiet', limits)).allowed).toBe(true);
  });
});
```

- **Capacity + retry hint:** exactly `capacity` requests pass, then a refusal with `retryAfterMs > 0`.
- **Refill:** take until the first refusal (the retry hint must be ≤ 100 ms for 10/s), wait 250 ms, a token is back.
- **Atomicity: 100 concurrent requests against a limit of 50 → exactly 50 allowed.** This is the test that proves the Lua script has no race. Without atomicity you'd typically see 51–60 allowed.
- **Expiry:** the key gets a TTL (`PTTL > 0`).
- **Project limits:** both buckets pass; charging real tokens pushes the token bucket into **debt**, which blocks; the request limit works independently; limits are **per project**.

**`tests/ratelimit.http.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import Redis from 'ioredis';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const ADMIN = process.env.ADMIN_API_KEY;
const { redis, prefix } = connectTestRedis();

function makeApp({ failOpen = true, authFailPerMinute = 1000, client = redis } = {}) {
  return createApp({
    checks: {},
    providers: { mock: createMockProvider() },
    redis: client,
    rateLimitOptions: { failOpen, authFailPerMinute, prefix },
  });
}

const app = makeApp();
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);
const chat = (a, key, content = 'hello') =>
  request(a).post('/v1/chat').set('Authorization', `Bearer ${key}`).send({ model: 'mock-1', messages: [{ role: 'user', content }] });

async function projectWithKey(limits) {
  const { body: project } = await admin('post', '/admin/projects').send({ name: `p-${Math.random()}`, limits });
  const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' });
  return key.key;
}

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestRedis(redis, prefix);
  redis.disconnect();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  await clearTestRedis(redis, prefix);
});

describe('rate limiting on /v1/chat', () => {
  it('requests per minute: 429 with Retry-After once the limit is used up', async () => {
    const key = await projectWithKey({ requestsPerMinute: 2 });
    const first = await chat(app, key);
    expect(first.status).toBe(200);
    expect(first.headers['x-ratelimit-limit-requests']).toBe('2');
    expect(first.headers['x-ratelimit-remaining-requests']).toBe('1');
    expect(first.headers['x-ratelimit-limit-tokens']).toBe('100000');

    expect((await chat(app, key)).status).toBe(200);
    const third = await chat(app, key);
    expect(third.status).toBe(429);
    expect(third.body.error).toMatchObject({ code: 'rate_limited', details: { limit: 'requests' } });
    expect(Number(third.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(third.headers['retry-after'])).toBeLessThanOrEqual(30); // 2/min → one every 30 s
  });

  it('tokens per minute: actual usage is charged after the response and blocks once in debt', async () => {
    const key = await projectWithKey({ tokensPerMinute: 10 });
    const long = 'a long prompt that will certainly use more than ten tokens in total';
    expect((await chat(app, key, long)).status).toBe(200); // allowed: bucket was full
    // The charge happens just after the response; the next request then sees the debt.
    await vi.waitFor(async () => {
      const res = await chat(app, key);
      expect(res.status).toBe(429);
      expect(res.body.error.details.limit).toBe('tokens');
    });
  });

  it('limits are per project', async () => {
    const small = await projectWithKey({ requestsPerMinute: 1 });
    const other = await projectWithKey({ requestsPerMinute: 1 });
    expect((await chat(app, small)).status).toBe(200);
    expect((await chat(app, small)).status).toBe(429);
    expect((await chat(app, other)).status).toBe(200);
  });

  describe('when Redis is down', () => {
    // A client pointed at a closed port that fails commands immediately.
    const dead = new Redis({ port: 1, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    dead.on('error', () => {});

    it('fail open (default): requests still go through, without limit headers', async () => {
      const key = await projectWithKey({ requestsPerMinute: 1 });
      const a = makeApp({ client: dead, failOpen: true });
      for (let i = 0; i < 3; i++) {
        const res = await chat(a, key);
        expect(res.status).toBe(200);
        expect(res.headers['x-ratelimit-limit-requests']).toBeUndefined();
      }
    });

    it('fail closed: 503 rate_limiter_unavailable', async () => {
      const key = await projectWithKey();
      const res = await chat(makeApp({ client: dead, failOpen: false }), key);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('rate_limiter_unavailable');
    });
  });
});

describe('failed-auth throttling per IP', () => {
  it('after N wrong keys, the IP gets 429 even before the database is checked', async () => {
    const a = makeApp({ authFailPerMinute: 3 });
    const good = await projectWithKey();
    for (let i = 0; i < 3; i++) expect((await chat(a, 'gwk_' + 'x'.repeat(43))).status).toBe(401);
    const blocked = await chat(a, 'gwk_' + 'x'.repeat(43));
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('too_many_auth_failures');
    expect(blocked.headers['retry-after']).toBeDefined();
    // Throttled by IP, so even a valid key from that IP waits (this stops key scanning).
    expect((await chat(a, good)).status).toBe(429);
  });

  it('successful requests do not count as failures', async () => {
    const a = makeApp({ authFailPerMinute: 2 });
    const good = await projectWithKey();
    for (let i = 0; i < 5; i++) expect((await chat(a, good)).status).toBe(200);
  });
});
```

The full HTTP flow with real Redis:

- **RPM:** a project with `requestsPerMinute: 3` → 3 × 200 with decreasing `X-RateLimit-Remaining-Requests`, then 429 with `Retry-After`.
- **TPM:** a small token limit; the first request's **actual** usage puts it in debt, the next request gets 429 `tokens`.
- **Per project:** one project's 429 doesn't affect another.
- **Redis down** (a Redis client pointed at a closed port): fail open → requests pass with no limit headers; fail closed → `503 rate_limiter_unavailable`.
- **Failed-auth throttling:** after N wrong keys from one IP → 429 **even with a valid key** (the IP is throttled before the database is checked); successful requests don't count.

Update the projects test for the new `limits` field:

**`tests/admin.projects.test.js`** (changes from M4 to M5: `+` lines added, `-` lines removed)

```diff
@@ -22,7 +22,27 @@ describe('/admin/projects', () => {
     expect(res.status).toBe(201);
     expect(Object.keys(res.body).sort()).toEqual([
-      'createdAt', 'description', 'id', 'name', 'status', 'updatedAt',
+      'createdAt', 'description', 'id', 'limits', 'name', 'status', 'updatedAt',
     ]);
     expect(res.body).toMatchObject({ name: 'support-bot', status: 'active' });
+    // No limits set → the server defaults apply (DEFAULT_RPM=60, DEFAULT_TPM=100000).
+    expect(res.body.limits).toEqual({ requestsPerMinute: 60, tokensPerMinute: 100000 });
+  });
+
+  it('sets limits on create, updates one without resetting the other, and null resets to default', async () => {
+    const { body: p } = await admin('post', '/admin/projects').send({ name: 'limited', limits: { requestsPerMinute: 10, tokensPerMinute: 5000 } });
+    expect(p.limits).toEqual({ requestsPerMinute: 10, tokensPerMinute: 5000 });
+
+    const { body: u1 } = await admin('patch', `/admin/projects/${p.id}`).send({ limits: { tokensPerMinute: 9000 } });
+    expect(u1.limits).toEqual({ requestsPerMinute: 10, tokensPerMinute: 9000 });
+
+    const { body: u2 } = await admin('patch', `/admin/projects/${p.id}`).send({ limits: { requestsPerMinute: null } });
+    expect(u2.limits).toEqual({ requestsPerMinute: 60, tokensPerMinute: 9000 });
+  });
+
+  it('rejects invalid limits', async () => {
+    for (const limits of [{ requestsPerMinute: 0 }, { requestsPerMinute: 1.5 }, { rpm: 10 }]) {
+      const res = await admin('post', '/admin/projects').send({ name: `bad-${JSON.stringify(limits)}`, limits });
+      expect(res.status).toBe(400);
+    }
   });
 
```

```bash
npm run test:run
```

---

## 9. Run it yourself

```bash
# a project limited to 3 requests per minute
curl -s -X PATCH localhost:3000/admin/projects/$PROJECT -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{"limits":{"requestsPerMinute":3}}'

for i in 1 2 3 4; do
  curl -s -o /dev/null -w "%{http_code} " localhost:3000/v1/chat -H "Authorization: Bearer $KEY" \
    -H "Content-Type: application/json" -d '{"model":"mock-1","messages":[{"role":"user","content":"hi"}]}'
done
# 200 200 200 429

curl -si localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"mock-1","messages":[{"role":"user","content":"hi"}]}' | grep -iE "retry-after|x-ratelimit|rate_limited"
```

Look inside Redis:

```bash
docker compose exec redis redis-cli KEYS 'rl:*'
docker compose exec redis redis-cli HGETALL rl:req:<projectId>
docker compose exec redis redis-cli PTTL rl:req:<projectId>
```

Try fail-open vs fail-closed: `docker compose stop redis`, chat (works, no limit headers); set `RATE_LIMIT_FAIL_OPEN=false`, restart, chat → 503.

Reset the limit to the default: `-d '{"limits":{"requestsPerMinute":null}}'`.

---

## 10. Commits

```text
feat(ratelimit): add atomic Redis token bucket (Lua) with post-paid token limits
feat(ratelimit): add per-project rate limits with server defaults and safe partial updates
feat(ratelimit): enforce RPM/TPM on /v1/chat with 429 + Retry-After, fail-open option and failed-auth throttling
```

**Next:** [Chapter 7 · M6: Budgets](07-M6-budgets.md)
