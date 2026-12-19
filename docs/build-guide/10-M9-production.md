# Chapter 10 · M9: Production Readiness

> **Goal:** turn a working project into a **deployable product**: security headers and CORS; two performance fixes found by **profiling under load** (an auth cache and lean inserts); a small, non-root **Docker** image; **CI** that tests every push against real databases; **k6 load tests** with honest numbers; and a **Render** deployment blueprint.
>
> **Code at the end of this chapter = commit `59425af`** (the finished project). Concepts and videos: [`docs/milestones/M9-production.md`](../milestones/M9-production.md). Step-by-step deploy: [`docs/DEPLOY.md`](../DEPLOY.md). Load-test results: [`docs/LOAD-TESTING.md`](../LOAD-TESTING.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Security headers and CORS](#2-security-headers-and-cors) · [3. Performance](#3-performance-measure-first-then-fix) · [4. Docker](#4-docker) · [5. CI](#5-continuous-integration-github-actions) · [6. Load tests](#6-load-tests-with-k6) · [7. Deploy](#7-deploying-to-render) · [8. Tests](#8-tests) · [9. Commits](#9-commits) · [10. Done](#10-youre-done)

---

## 1. What we are building and why

"It works on my laptop" isn't production. Production means: safe defaults against browser attacks, known performance limits, the same build everywhere, automatic checks on every change, and a repeatable deploy.

```mermaid
flowchart LR
  Dev[git push] --> CI[GitHub Actions<br/>tests on Node 22 + 24<br/>npm audit<br/>docker build + non-root check]
  CI -->|green| R[Render<br/>autoDeployTrigger: checksPass]
  R -->|build| IMG[Docker image<br/>node:22-alpine, USER node]
  IMG --> APP[gateway container<br/>healthCheckPath /ready]
  APP -->|mongodb+srv:// TLS| ATLAS[(MongoDB Atlas)]
  APP -->|rediss:// TLS| UP[(Upstash Redis)]
  APP --> G[Gemini / Groq]
```

---

## 2. Security headers and CORS

```bash
npm install helmet cors
```

**`package.json`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -15,10 +15,18 @@
     "node": ">=20"
   },
-  "keywords": ["llm", "api-gateway", "rate-limiting", "redis", "express"],
+  "keywords": [
+    "llm",
+    "api-gateway",
+    "rate-limiting",
+    "redis",
+    "express"
+  ],
   "author": "Sarthak Rastogi",
   "license": "MIT",
   "dependencies": {
+    "cors": "^2.8.6",
     "dotenv": "^18.0.10",
     "express": "^5.3.0",
+    "helmet": "^9.0.0",
     "ioredis": "^6.1.1",
     "mongoose": "^9.13.4",
```

### 2.1 Config

**`src/config/config.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -64,4 +64,15 @@ const envSchema = z.object({
   // Chaos switch (/admin/chaos) for demos and load tests. NEVER true in production.
   CHAOS_ENABLED: bool.default('false'),
+  // Browser origins allowed to call the API (comma-separated), e.g.
+  // "https://app.example.com,https://admin.example.com". Empty = no CORS (server-to-server only).
+  // How long a successful API key lookup is cached in memory (ms). 0 disables
+  // the cache. This is also the longest a revoked key can keep working on OTHER
+  // instances (the instance that handled the revoke clears its cache at once).
+  AUTH_CACHE_TTL_MS: z.coerce.number().int().min(0).max(300_000).default(10_000),
+  CORS_ORIGINS: z
+    .string()
+    .default('')
+    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean))
+    .pipe(z.array(z.url({ protocol: /^https?$/ }))),
 });
 
```

(The CORS comment ended up above `AUTH_CACHE_TTL_MS` when the two were added; it belongs to `CORS_ORIGINS` below it. Move it when you type it.)

- `CORS_ORIGINS`: a comma-separated string → `.transform(...)` splits, trims, removes empties → `.pipe(z.array(z.url({ protocol: /^https?$/ })))` validates **each** entry as an http(s) URL. `.pipe` hands the transformed value to a second schema. Empty (the default) → `[]` → no CORS at all.
- `AUTH_CACHE_TTL_MS`: section 3.1.

**`.env.example`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -62,2 +62,11 @@ BREAKER_COOLDOWN_MS=30000
 # NEVER enable in production.
 CHAOS_ENABLED=false
+
+# How long a successful API key lookup is cached in memory (ms). 0 = off.
+# Also the longest a revoked key keeps working on OTHER instances.
+AUTH_CACHE_TTL_MS=10000
+
+# Browser origins allowed to call the API cross-origin (comma-separated).
+# Empty = no CORS headers at all (server-to-server clients don't need CORS).
+# Example: CORS_ORIGINS=https://app.example.com,http://localhost:5173
+CORS_ORIGINS=
```

### 2.2 `app.js`: helmet and CORS

**`src/app.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -9,4 +9,6 @@ import path from 'node:path';
 import { fileURLToPath } from 'node:url';
 import express from 'express';
+import helmet from 'helmet';
+import cors from 'cors';
 import { requestId } from './middleware/requestId.js';
 import { notFound, errorHandler } from './middleware/errorHandler.js';
@@ -24,4 +26,5 @@ import { createChaos } from './providers/chaos.js';
 import { createUsageRecorder } from './services/usageRecorder.js';
 import { UsageLog } from './models/UsageLog.js';
+import { configureAuthCache } from './services/authCache.js';
 
 const DASHBOARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/dist');
@@ -42,6 +45,9 @@ export function createApp({
   },
   chaosEnabled = config.CHAOS_ENABLED,
+  corsOrigins = config.CORS_ORIGINS,
+  authCacheTtlMs = config.AUTH_CACHE_TTL_MS,
 } = {}) {
   const app = express();
+  configureAuthCache({ ttlMs: authCacheTtlMs });
   // Behind N proxies, take the client IP from X-Forwarded-For (used for
   // failed-auth throttling). 0 = no proxy: use the socket address.
@@ -60,4 +66,42 @@ export function createApp({
   // Order matters: middleware runs top to bottom for every request.
   app.use(requestId);
+
+  // Security headers (M9): HSTS, X-Content-Type-Options: nosniff, frame-ancestors 'none',
+  // a Content-Security-Policy for the dashboard (scripts only from our origin), and more.
+  app.use(
+    helmet({
+      contentSecurityPolicy: {
+        directives: {
+          defaultSrc: ["'self'"],
+          scriptSrc: ["'self'"],
+          styleSrc: ["'self'"],
+          imgSrc: ["'self'", 'data:'],
+          connectSrc: ["'self'"],
+          frameAncestors: ["'none'"],
+          objectSrc: ["'none'"],
+          baseUri: ["'none'"],
+          formAction: ["'self'"],
+          // HTTPS is enforced by the platform + HSTS; upgrading would break plain-http local runs.
+          upgradeInsecureRequests: null,
+        },
+      },
+    }),
+  );
+
+  // CORS (M9): only for the listed browser origins. Tokens travel in the
+  // Authorization header (never cookies), so credentials mode stays off.
+  if (corsOrigins.length) {
+    app.use(
+      cors({
+        origin: corsOrigins,
+        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
+        allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
+        exposedHeaders: ['X-Request-Id', 'Retry-After', 'X-RateLimit-Limit-Requests', 'X-RateLimit-Remaining-Requests',
+          'X-RateLimit-Limit-Tokens', 'X-RateLimit-Remaining-Tokens', 'X-Gateway-Provider', 'X-Gateway-Cost-Usd',
+          'X-Gateway-Latency-Ms', 'X-Gateway-Fallback-From', 'X-Budget-Remaining-Usd', 'X-Budget-Warning', 'X-Budget-Downgraded-From'],
+        maxAge: 600,
+      }),
+    );
+  }
   // Parse JSON bodies, capped at 1 MB so one huge request can't eat all memory.
   app.use(express.json({ limit: '1mb' }));
```

**helmet** sets a dozen security headers with one line. The important ones:

| Header | What it prevents |
|---|---|
| `Strict-Transport-Security` (HSTS) | After the first HTTPS visit, the browser refuses plain HTTP to this domain for a year: no downgrade attacks on public Wi-Fi. |
| `X-Content-Type-Options: nosniff` | The browser must trust our `Content-Type` and not "guess", which could turn an uploaded text file into executable script. |
| `Content-Security-Policy` (CSP) | Which sources the **dashboard page** may load scripts, styles, images and connections from. |
| `frame-ancestors 'none'` (in the CSP) + `X-Frame-Options` | No other site can embed us in an invisible `<iframe>` (**clickjacking**). |
| `Referrer-Policy: no-referrer` | Our URLs aren't leaked to other sites in the `Referer` header. |

**Our CSP**, directive by directive:

- `defaultSrc 'self'`: by default, load anything only from our own origin.
- `scriptSrc 'self'`: **scripts only from our own files.** Even if an attacker managed to inject `<script>` into the page (XSS), the browser refuses to run it. Vite's build produces plain script files, so the dashboard needs nothing else.
- `styleSrc 'self'`, `imgSrc 'self' data:` (`data:` for small inline images), `connectSrc 'self'` (fetch only to our own API).
- `objectSrc 'none'` (no Flash/plugins), `baseUri 'none'` (no `<base>` tag tricks), `formAction 'self'`.
- `upgradeInsecureRequests: null`: helmet's default adds `upgrade-insecure-requests`, which makes the browser rewrite every `http://` request to `https://`. On `http://localhost` (no HTTPS) the dashboard would then fail to load anything. In production, HTTPS is already enforced by the platform plus HSTS, so we remove it. (A test in `security.test.js` checks that the directive stays off.)

**CORS**, in plain words: browsers block a web page on site A from reading responses from site B, unless B **explicitly allows** A with `Access-Control-Allow-Origin`. This protects users: a malicious site can't use your logged-in browser to read your data from other sites.

- **Server-to-server clients** (backends, scripts, curl) **don't use CORS at all**: it's a browser rule. So by default we send **no** CORS headers.
- Only if someone builds a browser app that calls the gateway directly do they list its origin in `CORS_ORIGINS`.
- `cors({ origin: corsOrigins, ... })`: only those exact origins.
- `allowedHeaders`: what the browser may send (`Authorization`, `Content-Type`, `X-Request-Id`).
- `exposedHeaders`: by default, browser JavaScript can only read a few "safe" response headers. Our useful ones (rate limits, cost, provider, budget...) must be **listed** to be readable.
- `maxAge: 600`: the browser may cache the **preflight** answer (the `OPTIONS` request browsers send before "non-simple" requests) for 10 minutes.
- **No `credentials: true`:** we never use cookies; tokens go in headers. Leaving credentials off removes a whole class of CSRF risk.

Order: helmet and CORS come **right after `requestId`**, before body parsing, so even error responses and preflights get the headers.

---

## 3. Performance: measure first, then fix

The rule: **don't optimise by guessing.** The load test (section 6) gave a baseline of **118 requests/second**. A **CPU profile** under load (`node --cpu-prof`, opened in Chrome DevTools → Performance) showed where the time went. Two problems stood out. Fixing them took capacity to **334 req/s** (2.8×).

### 3.1 The auth cache

**Problem:** every `/v1` request did **two MongoDB reads** (the key, then its project) before doing anything else: the biggest single cost per request.

**Fix:** cache successful lookups **in memory** for a short time.

**`src/services/authCache.js`**

```js
// Short-lived, in-process cache of successful API key lookups.
//
// Without it, EVERY /v1 request makes two MongoDB reads (key + project) before
// doing any real work. Load tests showed those reads were the biggest single
// cost per request. With it, a busy key costs two Mongo reads per TTL window.
//
// The trade-off is freshness: a change made through the admin API on THIS
// instance clears the cache immediately, but another instance may keep using
// a cached entry until it expires. So the TTL is the worst-case delay before a
// revoked key or disabled project stops working everywhere. Keep it short.
//
// Only SUCCESSFUL lookups are cached. Caching misses would let anyone fill the
// memory by sending random keys.

const MAX_ENTRIES = 10_000;

let ttlMs = 0; // 0 = cache disabled
const entries = new Map(); // keyHash -> { value, expiresAt }

/** Set the TTL (createApp calls this from config). Also empties the cache. */
export function configureAuthCache({ ttlMs: ms = 0 } = {}) {
  ttlMs = ms;
  entries.clear();
}

export function getCachedAuth(hash, now = Date.now()) {
  if (!ttlMs) return null;
  const hit = entries.get(hash);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    entries.delete(hash);
    return null;
  }
  return hit.value;
}

export function setCachedAuth(hash, value, now = Date.now()) {
  if (!ttlMs) return;
  // Map keeps insertion order, so the first key is the oldest. Evicting it
  // bounds memory without a full LRU implementation.
  if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
  entries.set(hash, { value, expiresAt: now + ttlMs });
}

/** Called after any admin change to keys or projects. Clearing everything is
 *  simple and safe: admin writes are rare, reads are constant. */
export function invalidateAuthCache() {
  entries.clear();
}
```

- Module-level `entries = new Map()`: key **hash** → `{ value: { key, project }, expiresAt }`. The plaintext key is never stored.
- `ttlMs = 0` means disabled. `configureAuthCache` sets it (called by `createApp`) and empties the cache.
- `getCachedAuth(hash, now)`: missing or expired → `null` (expired entries are deleted on read: **lazy expiry**, no timer needed). `now` is a parameter for tests.
- `setCachedAuth`: **bounded** at 10,000 entries. A JS `Map` remembers **insertion order**, so `entries.keys().next().value` is the oldest entry: delete it when full. Simpler than a full LRU (least recently used) cache, and good enough here.
- `invalidateAuthCache()`: clear **everything**. Called after any admin change. Admin writes are rare, so throwing away the whole cache costs nothing noticeable, and it's impossible to forget a related entry.
- **Only successful lookups are cached.** Caching "this key is invalid" would let an attacker fill memory by sending millions of random keys.
- **The trade-off (in the comment):** freshness. A revoke on **this** instance clears its cache immediately. **Another** instance may keep accepting a revoked key until its entry expires: at most `AUTH_CACHE_TTL_MS` (10 s). That's the deliberate cost. (*Alternatives:* Redis pub/sub to broadcast invalidations to all instances; caching in Redis instead of memory, which is shared but costs a network round-trip; or no cache.)

**`src/services/apiKeys.service.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -6,4 +6,5 @@ import { generateApiKey, hashApiKey, looksLikeApiKey } from '../lib/apiKeys.js';
 import { getProjectOrThrow } from './projects.service.js';
 import { logger } from '../lib/logger.js';
+import { getCachedAuth, invalidateAuthCache, setCachedAuth } from './authCache.js';
 
 const DAY_MS = 24 * 60 * 60 * 1000;
@@ -63,4 +64,5 @@ export async function revokeKey(keyId) {
   // The filter { revokedAt: null } makes "check + set" a single atomic operation.
   await ApiKey.updateOne({ _id: keyId, revokedAt: null }, { $set: { revokedAt: new Date() } });
+  invalidateAuthCache(); // a revoked key must stop working now, not when the cache expires
   const key = await ApiKey.findById(keyId).lean();
   if (!key) throw new AppError(404, 'key_not_found', 'API key not found');
@@ -77,6 +79,15 @@ export async function authenticateKey(plaintext) {
 
   if (!looksLikeApiKey(plaintext)) throw invalid(); // skip the DB for obvious junk
+  const hash = hashApiKey(plaintext);
 
-  const key = await ApiKey.findOne({ hash: hashApiKey(plaintext) }).lean();
+  const cached = getCachedAuth(hash);
+  if (cached) {
+    // Expiry is time-based, so re-check it even on a cache hit.
+    if (keyStatus(cached.key) !== 'active') throw invalid();
+    touchLastUsed(cached.key);
+    return cached;
+  }
+
+  const key = await ApiKey.findOne({ hash }).lean();
   if (!key || keyStatus(key) !== 'active') throw invalid();
 
@@ -84,12 +95,21 @@ export async function authenticateKey(plaintext) {
   if (!project || project.status !== 'active') throw invalid();
 
+  setCachedAuth(hash, { key, project });
   touchLastUsed(key);
   return { key, project };
 }
 
+/** True if this key is in the auth cache (so it was valid moments ago). */
+export function isCachedKey(plaintext) {
+  return looksLikeApiKey(plaintext) && getCachedAuth(hashApiKey(plaintext)) !== null;
+}
+
 /** Fire-and-forget: a failed timestamp write must never fail the user's request. */
 function touchLastUsed(key) {
   const now = Date.now();
   if (key.lastUsedAt && now - key.lastUsedAt.getTime() < LAST_USED_WRITE_INTERVAL_MS) return;
+  // Update our copy too: with the auth cache this object is reused across
+  // requests, and a stale lastUsedAt would cause a write on every request.
+  key.lastUsedAt = new Date(now);
   ApiKey.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date(now) } }).catch((err) =>
     logger.warn('failed to update key lastUsedAt', { keyId: String(key._id), name: err.name }),
```

- Hash once; check the cache first.
- **On a cache hit, expiry is re-checked:** a key can **expire** while it's cached (expiry is about time passing, not an admin action), so `keyStatus(cached.key)` runs on every hit.
- On a miss: the two reads as before, then `setCachedAuth`.
- `revokeKey` → `invalidateAuthCache()`.
- `isCachedKey(plaintext)`: "was this key valid moments ago?". Used by `authKey` below.
- `touchLastUsed` now also updates the **cached object's** `lastUsedAt`. Before the cache, each request had a fresh object from Mongo. Now the same object is reused, and without this line, a stale `lastUsedAt` would trigger a database write on **every** request.

**`src/services/projects.service.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -4,4 +4,5 @@ import { Project } from '../models/Project.js';
 import { AppError } from '../lib/errors.js';
 import config from '../config/config.js';
+import { invalidateAuthCache } from './authCache.js';
 
 const DUPLICATE_KEY = 11000; // MongoDB error code for a unique-index violation
@@ -106,4 +107,5 @@ export async function updateProject(id, changes) {
     .catch(rethrowDuplicate);
   if (!project) throw new AppError(404, 'project_not_found', 'Project not found');
+  invalidateAuthCache(); // new limits/budget/status apply to the very next request
   return toPublicProject(project);
 }
```

- Changing a project's status, limits or budget clears the cache, so the change applies to the very next request.

**`src/middleware/authKey.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -8,5 +8,5 @@ import { AppError } from '../lib/errors.js';
 import { logger } from '../lib/logger.js';
 import { getBearerToken } from '../lib/bearer.js';
-import { authenticateKey } from '../services/apiKeys.service.js';
+import { authenticateKey, isCachedKey } from '../services/apiKeys.service.js';
 import { effectiveLimits, publicBudget } from '../services/projects.service.js';
 
@@ -37,5 +37,8 @@ export function createAuthKey({ limiter = null, authFailPerMinute = 30 } = {}) {
 
   return async function authKey(req, res, next) {
-    if (await throttled(req, res)) {
+    // A key that authenticated moments ago (auth cache hit) skips the Redis
+    // round trip of the failed-attempt check: that check exists to protect
+    // the database from guessing, and a cache hit doesn't touch the database.
+    if (!isCachedKey(getBearerToken(req)) && (await throttled(req, res))) {
       throw new AppError(429, 'too_many_auth_failures', 'Too many invalid API key attempts; try again later');
     }
```

- The failed-attempt throttle costs a Redis round-trip per request. It exists to protect **the database** from key-guessing. A cache hit doesn't touch the database, so for a cached (recently valid) key we skip it.

**`vitest.config.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -17,4 +17,7 @@ export default defineConfig({
       GEMINI_API_KEY: '',
       GROQ_API_KEY: '',
+      // Tests change keys/projects directly in the DB, so caching is off by
+      // default; tests/authCache.test.js turns it on explicitly.
+      AUTH_CACHE_TTL_MS: '0',
     },
   },
```

- Tests often change keys and projects **directly in the database** (bypassing the admin API that clears the cache), so the cache is **off** by default in tests; `authCache.test.js` turns it on explicitly.

### 3.2 Lean usage inserts

**Problem:** the profile and the latency graph showed a spike **once a second**, exactly the usage recorder's flush interval. `insertMany` was turning each of ~100 plain objects into a full Mongoose document (casting and validating every field): **20–70 ms of synchronous CPU**, during which the event loop can't serve **any** request. Node is single-threaded: anything synchronous blocks everyone.

**Fix:** `lean: true` skips the hydration (0.1 ms instead of 20–70 ms). Since Mongoose no longer casts types, the rows must already have the exact stored types.

**`src/services/usageRecorder.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -47,5 +47,9 @@ export function createUsageRecorder({ model, flushIntervalMs = 1000, maxBatch =
       try {
         // ordered:false → one bad row doesn't stop the rest from being inserted.
-        await model.insertMany(batch, { ordered: false });
+        // lean:true → skip building a full Mongoose document per row. Hydrating and
+        // validating 100 documents blocked the event loop for 20-70 ms on every
+        // flush, which showed up as latency spikes once a second under load.
+        // The rows are built with correct types by trackUsage, so nothing is lost.
+        await model.insertMany(batch, { ordered: false, lean: true });
       } catch (err) {
         // Put the batch back (at the front) to retry on the next tick, within the cap.
```

**`src/middleware/trackUsage.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -10,4 +10,5 @@
 //   res.locals.fallbackFrom                           set when a fallback model answered (M7)
 //   res.locals.errorCode                               set by errorHandler
+import mongoose from 'mongoose';
 import { getModel } from '../providers/catalog.js';
 import { costNanoUsd } from '../lib/cost.js';
@@ -25,7 +26,9 @@ export function trackUsage(recorder) {
       const ok = res.statusCode < 400 && !l.errorCode && res.writableFinished;
 
-      recorder.record({
-        projectId: req.auth.projectId,
-        keyId: req.auth.keyId,
+      // Rows are inserted "lean" (no Mongoose casting or validation, see
+      // usageRecorder.js), so build them with the exact stored types here.
+      recorder.record(withoutUndefined({
+        projectId: new mongoose.Types.ObjectId(req.auth.projectId),
+        keyId: new mongoose.Types.ObjectId(req.auth.keyId),
         requestId: req.id,
         model: modelId,
@@ -42,7 +45,13 @@ export function trackUsage(recorder) {
         stream: Boolean(l.stream),
         createdAt: new Date(),
-      });
+      }));
     });
     next();
   };
 }
+
+/** Leave unset fields out of the stored row instead of storing nulls. */
+function withoutUndefined(row) {
+  for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
+  return row;
+}
```

- `new mongoose.Types.ObjectId(req.auth.projectId)`: real ObjectIds, not strings. (A string would be stored as a string, and every `$match` by ObjectId in the reports would silently miss it.)
- `withoutUndefined(row)`: Mongoose used to drop `undefined` fields; the raw driver would store them as `null`. This removes them first.

**`tests/usageRecorder.test.js`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -15,5 +15,5 @@ describe('usage recorder (write-behind)', () => {
     expect(model.insertMany).toHaveBeenCalledTimes(1);
     expect(model.insertMany.mock.calls[0][0]).toEqual([{ n: 1 }, { n: 2 }]);
-    expect(model.insertMany.mock.calls[0][1]).toEqual({ ordered: false });
+    expect(model.insertMany.mock.calls[0][1]).toEqual({ ordered: false, lean: true });
     await rec.stop();
   });
@@ -80,5 +80,5 @@ describe('usage recorder (write-behind)', () => {
     rec.record({ last: true });
     await rec.stop();
-    expect(model.insertMany).toHaveBeenCalledWith([{ last: true }], { ordered: false });
+    expect(model.insertMany).toHaveBeenCalledWith([{ last: true }], { ordered: false, lean: true });
   });
 });
```

---

## 4. Docker

**Why Docker?** The image contains the exact Node version, dependencies and code. It runs the same on your laptop, in CI and on Render: no "works on my machine".

**`Dockerfile`**

```dockerfile
# syntax=docker/dockerfile:1
# Multi-stage build: heavy build tools stay in the build stages, and the final
# image contains only production dependencies, the source and the built dashboard.

# ---- Stage 1: build the React dashboard into static files -------------------
FROM node:22-alpine AS dashboard
WORKDIR /dashboard
# Copy lockfiles first so `npm ci` is cached until dependencies actually change.
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci
COPY dashboard/ ./
RUN npm run build

# ---- Stage 2: install production-only server dependencies -------------------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- Stage 3: the runtime image -----------------------------------------------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

# Files are owned by root and only readable by the app user: a compromised
# process cannot rewrite its own code.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY --from=dashboard /dashboard/dist ./dashboard/dist

# Never run as root inside the container. The official image ships a `node` user.
USER node

EXPOSE 3000

# Liveness probe for `docker run`/compose. Uses Node's built-in fetch, so the
# image needs no curl/wget.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Exec form: node is PID 1 and receives SIGTERM directly, so graceful shutdown runs.
CMD ["node", "src/server.js"]
```

**Multi-stage build:** three `FROM` stages. Only the **last** one becomes the final image; the others are thrown away after copying what's needed out of them.

1. **`dashboard` stage:** installs the dashboard's dev dependencies (Vite, React) and builds static files. Those build tools never reach the final image.
2. **`deps` stage:** `npm ci --omit=dev`: only production dependencies (no Vitest, Supertest, nodemon). `npm cache clean --force` removes the download cache.
3. **`runtime` stage:** a clean `node:22-alpine` with only `node_modules`, `package.json`, `src/` and the built `dashboard/dist`.

Line by line:

- `# syntax=docker/dockerfile:1`: use the current Dockerfile syntax.
- `FROM node:22-alpine`: **Alpine Linux** is tiny (~5 MB base vs ~100+ MB for Debian-based images): faster pulls, fewer packages with possible vulnerabilities. *Alternative:* `node:22-slim` (Debian, better compatibility for native modules; we have none) or Google's "distroless" images (even smaller, no shell at all).
- **Layer caching:** `COPY package.json package-lock.json ./` then `RUN npm ci` **before** copying the source. Docker caches each step; if only your code changed, the slow `npm ci` step is reused from cache. If you copied everything first, every code change would reinstall all dependencies.
- `ENV NODE_ENV=production`: Express and other libraries enable production optimisations.
- `USER node`: **don't run as root.** If an attacker found a code-execution bug, as root they could do anything inside the container (and root in a container is closer to root on the host than you'd like). The official Node image includes an unprivileged `node` user. The files were copied as root, so the app can **read** but not **modify** its own code.
- `EXPOSE 3000`: documentation of the port (it doesn't publish it by itself).
- `HEALTHCHECK`: Docker runs this every 15 s. It uses Node's built-in `fetch` to call `/health`, so the image doesn't need `curl` (one less tool for an attacker to use).
- **`CMD ["node", "src/server.js"]`**, the "exec form" (a JSON array), **not** `npm start` or `CMD node src/server.js`. With the exec form, `node` is process 1 and receives `SIGTERM` directly, so our graceful shutdown runs. With `npm start` (or the shell form), the signal goes to `npm`/`sh`, which often doesn't forward it: the container gets killed hard after the timeout and in-flight requests are cut off.

**`.dockerignore`**

```gitignore
# Keep the build context small and secrets out of the image.
.git
.env
.env.*
!.env.example
node_modules
dashboard/node_modules
dashboard/dist
coverage
tests
docs
load
*.log
.vscode
.idea
```

- Like `.gitignore` but for the Docker **build context** (what's sent to Docker when building).
- **`.env` is excluded:** secrets must never be baked into an image (anyone with the image could read them). Secrets come from the environment at **run** time.
- `node_modules` excluded: they're installed fresh inside the image (your Windows `node_modules` could even contain Windows-specific binaries).
- `tests`, `docs`, `load`, `.git`: not needed at runtime, and smaller context = faster builds.

**`docker-compose.yml`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -1,6 +1,34 @@
-# Local infrastructure: `docker compose up -d` starts MongoDB and Redis.
-# The gateway itself runs with `npm run dev` for now; an `api` service is
-# added here in the deployment milestone so the whole stack starts with one command.
+# Local stack.
+#   docker compose up -d                          -> only the databases (run the gateway with `npm run dev`)
+#   docker compose --profile full up -d --build   -> the whole stack, gateway included, on http://localhost:3000
+# Secrets (ADMIN_API_KEY, ENCRYPTION_KEY, provider keys) are read from your .env file.
 services:
+  api:
+    # In the "full" profile so plain `docker compose up -d` keeps starting only the databases.
+    profiles: ["full"]
+    build: .
+    ports:
+      - "3000:3000"
+    env_file:
+      - path: .env
+        required: false
+    environment:
+      # Inside the compose network the databases are reached by service name,
+      # so these override the localhost URLs from .env.
+      MONGO_URI: mongodb://mongo:27017/llm_gateway
+      REDIS_URL: redis://redis:6379
+      NODE_ENV: production
+      # From your shell or .env; for load/chaos.js only. Never true in production.
+      CHAOS_ENABLED: ${CHAOS_ENABLED:-false}
+    depends_on:
+      mongo:
+        condition: service_healthy
+      redis:
+        condition: service_healthy
+    restart: unless-stopped
+    read_only: true # the app never writes to disk
+    security_opt:
+      - no-new-privileges:true
+
   mongo:
     image: mongo:7
```

- A new `api` service that builds and runs the image, so the **whole stack** starts with one command.
- **`profiles: ["full"]`:** services in a profile only start when that profile is requested. Plain `docker compose up -d` still starts **only** the databases (the normal dev workflow with `npm run dev`); `docker compose --profile full up -d --build` starts everything.
- `env_file: .env` (`required: false`) loads your secrets; `environment:` **overrides** the database URLs, because inside Docker's network the databases are reached by **service name** (`mongo`, `redis`), not `127.0.0.1`.
- `CHAOS_ENABLED: ${CHAOS_ENABLED:-false}`: compose **variable interpolation**: take it from your shell, default `false`. (Needed for the chaos load test.)
- `depends_on: condition: service_healthy`: wait until the healthchecks from M0 pass.
- `restart: unless-stopped`: restart if it crashes.
- **`read_only: true`:** the container's filesystem is read-only. The app never writes files, so if an attacker got code execution they couldn't drop files either.
- `no-new-privileges`: processes can't gain more privileges (e.g. via setuid binaries).

**`.gitignore`** (changes from M8 to M9: `+` lines added, `-` lines removed)

```diff
@@ -15,2 +15,5 @@ Thumbs.db
 
 dashboard/dist/
+
+# k6 summary exports (numbers are written up in docs/LOAD-TESTING.md)
+load/results/
```

---

## 5. Continuous Integration: GitHub Actions

Create `.github/workflows/ci.yml`. GitHub runs it automatically on every push and pull request to `main`.

**`.github/workflows/ci.yml`**

```yaml
# CI: every push and pull request to main must pass tests, a dependency audit,
# and a Docker build before it counts as green.
name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

# A newer push to the same branch cancels the older, now-useless run.
concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

# Least privilege: the workflow only needs to read the code.
permissions:
  contents: read

jobs:
  test:
    name: Tests (Node ${{ matrix.node }})
    runs-on: ubuntu-latest
    timeout-minutes: 15
    strategy:
      fail-fast: false
      matrix:
        node: [22, 24]
    # Real MongoDB 7 and Redis 7, same as docker-compose. Tests reach them on localhost.
    services:
      mongo:
        image: mongo:7
        ports: ['27017:27017']
        options: >-
          --health-cmd "mongosh --quiet --eval 'db.adminCommand(\"ping\")'"
          --health-interval 5s --health-timeout 5s --health-retries 10
      redis:
        image: redis:7
        ports: ['6379:6379']
        options: >-
          --health-cmd "redis-cli ping"
          --health-interval 5s --health-timeout 5s --health-retries 10
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: ${{ matrix.node }}
          cache: npm
      - run: npm ci
      - run: npm run test:run

  audit:
    name: Dependency audit
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
      # Fail on high/critical vulnerabilities in what actually ships (not dev tools).
      - run: npm audit --omit=dev --audit-level=high
      - run: npm audit --omit=dev --audit-level=high
        working-directory: dashboard

  docker:
    name: Docker build
    runs-on: ubuntu-latest
    timeout-minutes: 15
    needs: test
    steps:
      - uses: actions/checkout@v7
      - name: Build the image
        run: docker build -t llm-gateway:ci .
      - name: Image must not run as root
        run: test "$(docker run --rm --entrypoint id llm-gateway:ci -u)" != "0"
```

- `on: push / pull_request` to `main`.
- `concurrency: group: ci-${{ github.ref }}, cancel-in-progress: true`: push twice quickly → the first, now-outdated run is cancelled.
- `permissions: contents: read`: **least privilege**. By default the workflow's token can write to the repo; ours only needs to read the code. If a compromised action ran in our workflow, it couldn't push anything.
- **Job `test`:**
  - `strategy.matrix.node: [22, 24]`: runs the whole suite on **both** Node versions in parallel (22 is the current LTS, 24 the next). `fail-fast: false`: one failing doesn't cancel the other, so you see both results.
  - **`services:`**: GitHub starts **real** MongoDB 7 and Redis 7 containers next to the job, with healthchecks, reachable on `localhost`. So CI runs the same integration tests you run locally, not mocks.
  - `actions/checkout` gets the code; `actions/setup-node` installs Node with an npm cache; `npm ci` installs **exactly** what's in `package-lock.json` (unlike `npm install`, it never changes the lock file, and fails if it's out of sync); then the tests.
- **Job `audit`:** `npm audit --omit=dev --audit-level=high`, for the server and the dashboard: fail if any **shipped** dependency has a known high or critical vulnerability. (`--omit=dev`: vulnerabilities in test tools don't reach production.)
- **Job `docker`:** `needs: test` (only after tests pass). Builds the image, then `docker run --rm --entrypoint id llm-gateway:ci -u` prints the user id inside the container; the step fails if it's `0` (root). The non-root rule is **enforced**, not just intended.

The README shows a CI badge from this workflow. Render deploys only commits whose CI passed (section 7).

---

## 6. Load tests with k6

**k6** (by Grafana) is a load-testing tool: you write scenarios in JavaScript, it runs them with many **virtual users** (VUs) and reports latency percentiles, throughput and errors. Note it runs JavaScript, but **it isn't Node**: no npm packages, only k6's own modules.

Install: <https://grafana.com/docs/k6/latest/set-up/install-k6/> (or run it with Docker: `docker run --rm -i grafana/k6 run - <load/chat.js`). Create the folder `load/`.

### Two load models: the key idea

- **Closed model** (`ramping-vus`): N users, each sends a request, waits for the answer, sends the next. The server is kept **saturated**, so this measures **capacity** (requests/second). Latency here is mostly time spent **waiting in a queue**, not real work.
- **Open model** (`constant-arrival-rate`): requests **arrive on a schedule** (e.g. 100/s) whether or not earlier ones finished, like real traffic. Kept below capacity, this measures real **per-request latency**.

Mixing these up is the most common load-testing mistake (the first version of this test did exactly that and reported a misleading 1-second p95). So there are separate scripts.

**`load/lib.js`**

```js
// Shared helpers for the k6 scripts. k6 runs JavaScript, but it is NOT Node:
// no npm packages, no fs. Only k6's own modules (k6/http, k6/metrics, ...).
import http from 'k6/http';
import { fail } from 'k6';

export const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const ADMIN_API_KEY = __ENV.ADMIN_API_KEY;

export function adminHeaders() {
  if (!ADMIN_API_KEY) fail('set ADMIN_API_KEY, e.g. k6 run -e ADMIN_API_KEY=... load/chat.js');
  return { Authorization: `Bearer ${ADMIN_API_KEY}`, 'Content-Type': 'application/json' };
}

/**
 * Create a throwaway project + API key for this run, using the admin API.
 * Runs once in k6's setup() stage; the returned key is shared by all virtual users.
 */
export function createProjectAndKey(name, body = {}) {
  const project = http.post(
    `${BASE_URL}/admin/projects`,
    JSON.stringify({ name: `${name}-${Date.now()}`, ...body }),
    { headers: adminHeaders() },
  );
  if (project.status !== 201) fail(`create project failed: ${project.status} ${project.body}`);
  const projectId = project.json('id');

  const key = http.post(
    `${BASE_URL}/admin/projects/${projectId}/keys`,
    JSON.stringify({ name: 'k6' }),
    { headers: adminHeaders() },
  );
  if (key.status !== 201) fail(`create key failed: ${key.status} ${key.body}`);
  return { projectId, apiKey: key.json('key') };
}

/** Disable the project afterwards so a leaked load-test key is useless. */
export function disableProject(projectId) {
  http.patch(`${BASE_URL}/admin/projects/${projectId}`, JSON.stringify({ status: 'disabled' }), {
    headers: adminHeaders(),
  });
}

export function chat(apiKey, model = 'mock-1', tags = {}) {
  return http.post(
    `${BASE_URL}/v1/chat`,
    JSON.stringify({ model, messages: [{ role: 'user', content: 'Say hello in five words.' }] }),
    { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, tags },
  );
}
```

- `__ENV.BASE_URL`, `__ENV.ADMIN_API_KEY`: k6 reads variables passed with `-e NAME=value`.
- `createProjectAndKey(name, body)`: creates a **throwaway** project + key through the admin API (in k6's `setup()` stage, which runs once before the test). Every run is isolated and needs no manual setup.
- `disableProject`: in `teardown()`, disables the project, so a leaked load-test key is useless.
- `chat(apiKey, model, tags)`: one `/v1/chat` request with the free mock model.

**`load/chat.js`**

```js
// Latency test: how much time does the gateway itself add to a request?
//
// It sends a FIXED rate of requests (open model: new requests arrive on schedule
// whether or not earlier ones finished), kept below the gateway's capacity.
// That measures real per-request latency. (A closed loop of users firing
// back-to-back always saturates the server, and then latency only measures
// queueing. That's what capacity.js is for.)
//
// The mock provider answers instantly, so every millisecond measured here is
// gateway work: auth lookup, rate limit + budget Lua scripts in Redis,
// validation, routing and the async usage log.
//
//   k6 run -e ADMIN_API_KEY=... [-e BASE_URL=http://localhost:3000] load/chat.js
import { check } from 'k6';
import { chat, createProjectAndKey, disableProject } from './lib.js';

export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 100), // requests per second
      timeUnit: '1s',
      duration: '60s',
      preAllocatedVUs: 20,
      maxVUs: 100, // if the gateway slows down, k6 adds users to keep the rate
    },
  },
  // The run FAILS (exit code 99) if these are not met, so it can gate CI or a deploy.
  thresholds: {
    http_req_failed: ['rate<0.01'], // under 1% errors
    // Gateway overhead in ms. The median is stable run to run, so it is the gate.
    // The tail (p95/p99) depends heavily on the machine: on a laptop running
    // Docker Desktop and k6 side by side it varied 15-580 ms between identical
    // runs. So it is only sanity-checked here (no request may hang); measure it
    // on real deployment hardware before promising a tail number.
    http_req_duration: ['med<20', 'max<10000'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  // Limits far above what the test sends, so we measure speed, not 429s.
  return createProjectAndKey('k6-chat', {
    limits: { requestsPerMinute: 1_000_000, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  const res = chat(apiKey);
  check(res, {
    'status is 200': (r) => r.status === 200,
    'has a reply': (r) => r.status === 200 && r.json('choices.0.message.content').length > 0,
  });
}

export function teardown({ projectId }) {
  disableProject(projectId);
}
```

- The **latency** test (open model): `RATE` requests/second (default 100) for 60 s. `preAllocatedVUs`/`maxVUs`: k6 adds users if needed to keep the rate.
- The mock answers instantly, so **every millisecond measured is gateway work**: auth, Lua scripts, validation, routing, logging.
- **`thresholds`**: pass/fail rules. The run **fails** (exit code 99) if errors ≥ 1%, the **median** ≥ 20 ms, any request takes ≥ 10 s, or checks fail. That makes it usable as a gate in CI or before a deploy.
- **Honest note (in the comment):** the tail (p95/p99) varied from 15 to 580 ms between **identical** runs on a laptop running Docker Desktop and k6 side by side. The median was stable, so the median is the gate. The tail must be re-measured on real deployment hardware before promising a number.
- `setup()` gives the project huge limits, so the test measures speed, not 429s.
- `check(res, {...})`: assertions per response, counted in the summary.

**`load/capacity.js`**

```js
// Capacity test: what is the most requests/second one gateway instance can serve?
//
// Closed model: 50 virtual users each send a request, wait for the answer, and
// immediately send the next. The server is kept saturated, so the interesting
// number is http_reqs per second (throughput). Latency here is mostly queueing
// and is NOT the gateway's per-request overhead (see chat.js for that).
//
//   k6 run -e ADMIN_API_KEY=... load/capacity.js
import { check } from 'k6';
import { chat, createProjectAndKey, disableProject } from './lib.js';

export const options = {
  scenarios: {
    saturate: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 50 }, // ramp up
        { duration: '60s', target: 50 }, // hold
        { duration: '5s', target: 0 },
      ],
    },
  },
  thresholds: {
    // Under full load the gateway may get slower, but it must not start failing.
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  return createProjectAndKey('k6-capacity', {
    limits: { requestsPerMinute: 1_000_000, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  check(chat(apiKey), { 'status is 200': (r) => r.status === 200 });
}

export function teardown({ projectId }) {
  disableProject(projectId);
}
```

- The **capacity** test (closed model): ramp to 50 VUs, hold 60 s, ramp down. The interesting output is `http_reqs` per second.

**`load/ratelimit.js`**

```js
// Correctness under concurrency: 50 virtual users fire 300 requests at once at
// a project limited to 100 requests/minute. A racy limiter (read, then write)
// would let more than 100 through; the atomic Lua token bucket must not.
//
//   k6 run -e ADMIN_API_KEY=... load/ratelimit.js
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { chat, createProjectAndKey, disableProject } from './lib.js';

const LIMIT = 100;
const allowed = new Counter('allowed_requests');
const limited = new Counter('rate_limited_requests');
const other = new Counter('unexpected_status');

export const options = {
  scenarios: {
    burst: { executor: 'shared-iterations', vus: 50, iterations: 300, maxDuration: '30s' },
  },
  thresholds: {
    // The bucket starts full (100) and refills at 100/60 ≈ 1.7 tokens per second,
    // so a burst lasting a couple of seconds may get 1-4 extra. Anything more is a bug.
    allowed_requests: [`count<=${LIMIT + 5}`],
    rate_limited_requests: [`count>=${300 - LIMIT - 5}`],
    unexpected_status: ['count==0'],
  },
};

export function setup() {
  return createProjectAndKey('k6-ratelimit', {
    limits: { requestsPerMinute: LIMIT, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  const res = chat(apiKey);
  if (res.status === 200) allowed.add(1);
  else if (res.status === 429) limited.add(1);
  else other.add(1);
  check(res, {
    '429 has Retry-After': (r) => r.status !== 429 || Number(r.headers['Retry-After']) >= 1,
  });
}

export function teardown({ projectId }) {
  disableProject(projectId);
}
```

- **Correctness under load:** 300 requests from 50 concurrent users against a project limited to **100 per minute**. Thresholds assert that **at most ~105** are allowed (100 + a few that refill during the run) and the rest get 429. This proves the Lua bucket holds under real concurrency.

**`load/chaos.js`**

```js
// Resilience under failure: make the primary provider fail half of its calls
// (plus 100 ms of extra latency) and check that clients still almost never see
// an error, thanks to retries, the circuit breaker and failover to the backup model.
//
// Needs the gateway started with CHAOS_ENABLED=true (never in production).
//   k6 run -e ADMIN_API_KEY=... load/chaos.js
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, adminHeaders, chat, createProjectAndKey, disableProject } from './lib.js';

const servedByFallback = new Counter('served_by_fallback');

export const options = {
  scenarios: {
    chaos: { executor: 'constant-vus', vus: 20, duration: '45s' },
  },
  thresholds: {
    // Half the primary's calls fail, yet clients should see (almost) none of it.
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  const chaos = http.put(
    `${BASE_URL}/admin/chaos/mock`,
    JSON.stringify({ failRate: 0.5, failKind: 'unavailable', latencyMs: 100 }),
    { headers: adminHeaders() },
  );
  if (chaos.status !== 200) fail(`enable chaos failed (${chaos.status}); is CHAOS_ENABLED=true?`);
  return createProjectAndKey('k6-chaos', {
    limits: { requestsPerMinute: 1_000_000, tokensPerMinute: 1_000_000_000 },
  });
}

export default function ({ apiKey }) {
  const res = chat(apiKey, 'mock-1');
  if (res.headers['X-Gateway-Fallback-From']) servedByFallback.add(1);
  check(res, { 'status is 200': (r) => r.status === 200 });
}

export function teardown({ projectId }) {
  http.del(`${BASE_URL}/admin/chaos`, null, { headers: adminHeaders() });
  disableProject(projectId);
}
```

- **Resilience under load:** in `setup()`, breaks the `mock` provider (50% failures + 100 ms latency) via the chaos API (needs `CHAOS_ENABLED=true`), runs 20 VUs for 45 s, and requires (almost) **zero** errors: retries and failover to `mock-2` absorb every failure. `teardown()` clears the chaos rules.

### The results (from `docs/LOAD-TESTING.md`)

| Test | Result |
|---|---|
| Capacity | 118 → 243 (auth cache) → **334 req/s** (lean inserts), 0 errors in 25,070 requests |
| Gateway overhead at 100 req/s | **median 4–6 ms** |
| Rate limit: 300 concurrent vs 100/min | 103 allowed, 197 × 429 |
| Chaos: 50% provider failures | **0 errors** in 2,824 requests, 351 served by fallback |

Run them yourself (gateway running with `npm start` or Docker):

```bash
k6 run -e ADMIN_API_KEY=$ADMIN load/chat.js
k6 run -e ADMIN_API_KEY=$ADMIN load/capacity.js
k6 run -e ADMIN_API_KEY=$ADMIN load/ratelimit.js
CHAOS_ENABLED=true docker compose --profile full up -d --build   # chaos needs the switch on
k6 run -e ADMIN_API_KEY=$ADMIN load/chaos.js
```

---

## 7. Deploying to Render

**`render.yaml`**

```yaml
# Render Blueprint: Render reads this file to create the service.
# Step-by-step instructions: docs/DEPLOY.md
services:
  - type: web
    name: llm-api-gateway
    runtime: docker # build from ./Dockerfile
    plan: free # 0.1 CPU / 512 MB; sleeps after 15 min idle (first request then takes ~1 min)
    region: singapore # closest to India; cannot be changed later
    healthCheckPath: /ready # deploys go live only once Mongo and Redis are reachable
    autoDeployTrigger: checksPass # deploy a commit only after GitHub Actions CI passes
    envVars:
      - key: NODE_ENV
        value: production
      # Render puts one proxy in front of the app; trust it so req.ip is the real
      # client IP (used by failed-auth throttling), not the proxy's.
      - key: TRUST_PROXY
        value: "1"
      - key: CHAOS_ENABLED
        value: "false"
      # Generated once by Render: a random base64-encoded 256-bit value.
      # ENCRYPTION_KEY must NEVER change afterwards, or stored provider keys can't be decrypted.
      - key: ADMIN_API_KEY
        generateValue: true
      - key: ENCRYPTION_KEY
        generateValue: true
      # Secrets you paste into the Render dashboard when creating the Blueprint.
      - key: MONGO_URI # MongoDB Atlas connection string
        sync: false
      - key: REDIS_URL # Upstash Redis URL, starts with rediss:// (TLS)
        sync: false
      - key: GEMINI_API_KEY
        sync: false
      - key: GROQ_API_KEY
        sync: false
      - key: CORS_ORIGINS
        sync: false
```

A **Blueprint**: Render reads this file from the repo and creates the service. Infrastructure described in code (**IaC**) can be reviewed and versioned like code.

- `runtime: docker`: build from our `Dockerfile` (same image as everywhere else).
- `plan: free`: 0.1 CPU and 512 MB; it **sleeps after 15 minutes idle**, and the first request afterwards waits ~1 minute to wake it. Fine for a portfolio.
- `region: singapore`: closest to India (can't be changed later).
- `healthCheckPath: /ready`: Render only switches traffic to a new deploy once `/ready` returns 200, i.e. Mongo and Redis are reachable. A broken deploy never goes live. (This is the readiness idea from M0, paying off.)
- **`autoDeployTrigger: checksPass`**: deploy a commit **only after GitHub Actions CI passes** on it.
- Env vars:
  - `TRUST_PROXY=1`: Render has one proxy in front (see Chapter 6, section 7).
  - `CHAOS_ENABLED=false`, always.
  - `generateValue: true` for `ADMIN_API_KEY` and `ENCRYPTION_KEY`: Render generates a random secret once. **`ENCRYPTION_KEY` must never change afterwards**, or stored provider keys can't be decrypted.
  - `sync: false` for `MONGO_URI`, `REDIS_URL`, provider keys, `CORS_ORIGINS`: Render asks you to paste them in its dashboard. Secrets are **never** in the repo.

**The managed databases:**

- **MongoDB Atlas** (free M0 cluster): a `mongodb+srv://...` URL (our config already accepts `+srv`). TLS is on by default.
- **Upstash Redis** (free): a `rediss://` URL. The double **s** = TLS. ioredis enables TLS automatically for `rediss://`, so no code change was needed: that's why the config accepted `rediss?://` since M0.

Follow **[`docs/DEPLOY.md`](../DEPLOY.md)** for the click-by-click steps: create the Atlas cluster and user, allow network access, create the Upstash database, connect the GitHub repo to Render as a Blueprint, paste the secrets, wait for `/ready`, then smoke-test the live URL.

---

## 8. Tests

**`tests/security.test.js`**

```js
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';

const base = { checks: {}, providers: { mock: createMockProvider() } };

describe('security headers (helmet)', () => {
  it('sets HSTS, nosniff, frame protection and a strict CSP; hides X-Powered-By', async () => {
    const res = await request(createApp(base)).get('/health');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=\d+/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('CORS', () => {
  it('sends no CORS headers when no origins are configured', async () => {
    const res = await request(createApp({ ...base, corsOrigins: [] })).get('/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows only listed origins, and answers preflight requests', async () => {
    const app = createApp({ ...base, corsOrigins: ['https://app.example.com'] });

    const ok = await request(app).get('/health').set('Origin', 'https://app.example.com');
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(ok.headers['access-control-expose-headers']).toContain('Retry-After');
    expect(ok.headers['access-control-allow-credentials']).toBeUndefined();

    const bad = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();

    const pre = await request(app)
      .options('/v1/chat')
      .set('Origin', 'https://app.example.com')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-headers']).toMatch(/Authorization/i);
  });
});
```

- Helmet's headers are present (HSTS, `nosniff`, frame protection, a CSP with `script-src 'self'`), `X-Powered-By` is gone, and **the CSP does not contain `upgrade-insecure-requests`** (the bug from section 2.2, locked down by a test).
- CORS: **no** CORS headers when no origins are configured; with origins: a listed origin is allowed and gets the exposed headers, an unlisted one isn't; **preflight** (`OPTIONS`) requests are answered.

**`tests/authCache.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ApiKey } from '../src/models/ApiKey.js';
import { configureAuthCache, getCachedAuth, invalidateAuthCache, setCachedAuth } from '../src/services/authCache.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const TTL = 10_000;
const app = createApp({ checks: {}, authCacheTtlMs: TTL });
const admin = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${ADMIN}`);
const me = (key) => request(app).get('/v1/me').set('Authorization', `Bearer ${key}`);

async function setup(keyBody = {}) {
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev', ...keyBody });
  return { project, key };
}

beforeAll(connectTestDb);
afterAll(async () => {
  configureAuthCache({ ttlMs: 0 }); // leave the module as other test files expect it
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  invalidateAuthCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('auth cache (unit)', () => {
  it('returns a value until its TTL passes, then forgets it', () => {
    configureAuthCache({ ttlMs: 1000 });
    setCachedAuth('h', { ok: 1 }, 0);
    expect(getCachedAuth('h', 999)).toEqual({ ok: 1 });
    expect(getCachedAuth('h', 1000)).toBeNull();
    configureAuthCache({ ttlMs: TTL });
  });

  it('is a no-op when the TTL is 0', () => {
    configureAuthCache({ ttlMs: 0 });
    setCachedAuth('h', { ok: 1 });
    expect(getCachedAuth('h')).toBeNull();
    configureAuthCache({ ttlMs: TTL });
  });
});

describe('auth cache (through the API)', () => {
  it('serves repeat requests from memory instead of MongoDB', async () => {
    const { key } = await setup();
    const findOne = vi.spyOn(ApiKey, 'findOne');
    for (let i = 0; i < 5; i++) expect((await me(key.key)).status).toBe(200);
    expect(findOne).toHaveBeenCalledTimes(1);
  });

  it('a key revoked through the admin API stops working immediately', async () => {
    const { key } = await setup();
    expect((await me(key.key)).status).toBe(200); // now cached
    await admin('post', `/admin/keys/${key.id}/revoke`);
    expect((await me(key.key)).status).toBe(401);
  });

  it('disabling the project through the admin API takes effect immediately', async () => {
    const { project, key } = await setup();
    expect((await me(key.key)).status).toBe(200);
    await admin('patch', `/admin/projects/${project.id}`).send({ status: 'disabled' });
    expect((await me(key.key)).status).toBe(401);
  });

  it('a key that expires while cached is rejected (expiry is re-checked on every hit)', async () => {
    const { key } = await setup({ expiresInDays: 1 });
    expect((await me(key.key)).status).toBe(200);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000);
    expect((await me(key.key)).status).toBe(401);
  });

  it('a change made elsewhere (another instance) is picked up once the TTL passes', async () => {
    const { key } = await setup();
    expect((await me(key.key)).status).toBe(200);
    // Simulate another gateway instance revoking the key: the DB changes, our cache doesn't know.
    await ApiKey.updateOne({ _id: key.id }, { revokedAt: new Date() });
    expect((await me(key.key)).status).toBe(200); // stale, within the TTL: the documented trade-off
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + TTL + 1);
    expect((await me(key.key)).status).toBe(401);
  });
});
```

- **Unit:** an entry is returned until its TTL passes; TTL 0 = no-op.
- **Through the API** (cache enabled with `authCacheTtlMs`):
  - repeat requests are served **from memory**: a spy on `ApiKey.findOne` shows one database read for many requests;
  - a key **revoked through the admin API** stops working **immediately**;
  - **disabling the project** takes effect immediately;
  - a key that **expires while cached** is rejected (the re-check);
  - a change made **directly in the database** (simulating another instance) is picked up once the TTL passes: the documented worst case, tested.

```bash
npm run test:run
# Test Files  32 passed (32)
#      Tests  229 passed (229)
```

---

## 9. Commits

```text
feat(security): add helmet security headers with a strict CSP and opt-in CORS allow-list
build(docker): add a multi-stage non-root Dockerfile and run the full stack with docker compose
ci: run tests on Node 22 and 24 against real Mongo and Redis, audit dependencies and build the Docker image
perf(auth): cache successful API key lookups in memory for a short TTL
perf(usage): insert usage-log batches lean to stop once-a-second event-loop stalls
test(load): add k6 latency, capacity, rate-limit and chaos scripts with measured results
deploy: add a Render blueprint (deploys after CI passes) and a step-by-step Atlas + Upstash + Render guide
```

---

## 10. You're done

You've built, from an empty folder:

- an authenticated multi-tenant API (projects, hashed keys, scopes);
- a provider abstraction with three adapters and encrypted credentials;
- write-behind usage logging with exact integer money;
- SSE streaming with backpressure, idle timeouts and disconnect handling;
- atomic distributed rate limits and budgets with Lua in Redis;
- retries with jitter, circuit breakers, failover and chaos testing;
- database-side analytics with percentiles and a dependency-free React dashboard;
- a hardened, tested, containerised, CI-gated deployment, with measured performance.

**How to talk about it in interviews:** pick any box in the [internal flow diagram](README.md#3-the-internal-flow-what-happens-inside-step-by-step) and explain **what** it does, **why** it's there, **what you'd have used instead**, and **what you measured**. The "Decisions" tables in each chapter and [`docs/DECISIONS.md`](../DECISIONS.md) are your answer bank.

**Ideas to extend it** (each is a good talking point):

- response caching: an exact-match cache in Redis, then a semantic cache with embeddings;
- HMAC-peppered key hashes, user accounts with roles for the admin side;
- shared circuit-breaker state and cache invalidation over Redis pub/sub;
- OpenTelemetry tracing and Prometheus metrics;
- React Testing Library tests for the dashboard.
