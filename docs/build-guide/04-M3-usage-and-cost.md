# Chapter 4 · M3: Usage and Cost

> **Goal:** every `/v1/chat` request (success **or** failure) leaves one **usage row** in MongoDB: who, which model, how many tokens, how many dollars, how long, what went wrong. Rows are written **off the request path**, in batches. Admins and clients can read reports built with MongoDB's **aggregation pipeline**.
>
> **Code at the end of this chapter = commit `4177098`.** Concepts and videos: [`docs/milestones/M3-usage-and-cost.md`](../milestones/M3-usage-and-cost.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Money](#2-money-without-floats-libcostjs) · [3. The usage row](#3-the-usage-row-modelsusagelogjs) · [4. Write-behind](#4-writing-rows-off-the-request-path) · [5. Tracking](#5-tracking-every-request) · [6. Reports](#6-usage-reports) · [7. Tests](#7-tests) · [8. Run it](#8-run-it-yourself) · [9. Commits](#9-commits)

---

## 1. What we are building and why

Without usage logs, the gateway is a black box: you can't answer "which app spent $40 yesterday?", "why is the support bot slow?", or "what happened to request `3f2c…`?". From this chapter on, every answer to those questions comes from one collection: `usagelogs`.

```mermaid
sequenceDiagram
  participant App as Client
  participant T as trackUsage
  participant H as chat handler
  participant Q as usageRecorder (memory queue)
  participant DB as MongoDB
  App->>T: POST /v1/chat
  T->>T: start timer, listen for res 'close'
  T->>H: next()
  H->>H: runChat → res.locals.model/provider/usage
  H-->>App: 200 + X-Gateway-Cost-Usd
  Note over T: res 'close' fires (after the response is sent)
  T->>Q: record(row)  — instant, in memory
  Note over Q: every 1 s, or when 100 rows wait
  Q->>DB: insertMany([row, row, ...])
```

The key design: **the client never waits for the usage write.** The row is put in a memory queue in microseconds after the response is already sent, and a background timer inserts queued rows in batches.

New endpoints:

| Endpoint | Who | Returns |
|---|---|---|
| `GET /admin/projects/:id/usage?from=&to=` | admin | totals + per-model breakdown |
| `GET /admin/projects/:id/usage/logs?limit=&status=` | admin | raw recent rows |
| `GET /v1/usage?from=&to=` | client | the same summary, **only for its own project** |

New response header on chat: `X-Gateway-Cost-Usd: 0.000001300`.

---

## 2. Money without floats: `lib/cost.js`

**`src/lib/cost.js`**

```js
// Turning token counts into money.
//
// Money is never stored as a float: 0.1 + 0.2 !== 0.3 in binary floating
// point, and tiny errors add up across millions of requests. We count in
// whole NANO-dollars (1 USD = 1,000,000,000 nano-USD), an integer.
//
// Prices are "USD per 1 million tokens", so per token:
//   price / 1e6 USD  =  price / 1e6 * 1e9 nano-USD  =  price * 1000 nano-USD
// e.g. $0.10 per 1M tokens = 100 nano-USD per token.
export const NANO_PER_USD = 1_000_000_000;

/** Cost of one request in integer nano-USD. */
export function costNanoUsd(price, { promptTokens = 0, completionTokens = 0 }) {
  if (!price) return 0;
  return Math.round(promptTokens * price.input * 1000 + completionTokens * price.output * 1000);
}

/** For display only: nano-USD → USD number. */
export function nanoToUsd(nano) {
  return nano / NANO_PER_USD;
}
```

**Why not just store dollars as a number like `0.0000013`?** JavaScript numbers are binary floating point. Try `0.1 + 0.2` in your browser console: `0.30000000000000004`. A single request's error is tiny, but add a million requests and the totals visibly drift. Financial software never stores money as floats.

**The fix: count in whole nano-dollars** (1 USD = 1,000,000,000 nano-USD). Integers add up exactly (up to 2^53, i.e. 9 million USD in nano units, far more than we'll ever count per row or per report).

- `NANO_PER_USD = 1_000_000_000`.
- The formula in the comment: prices are "USD per **1 million** tokens". Per token that's `price / 1e6` USD, which is `price / 1e6 × 1e9 = price × 1000` nano-USD. So `$0.10 per 1M tokens` = `100 nano-USD per token`.
- `costNanoUsd(price, { promptTokens = 0, completionTokens = 0 })`: input and output tokens priced separately. `if (!price) return 0`: unknown model (e.g. a rejected request for `"gpt-5"`) costs nothing. `Math.round(...)`: some prices like `0.05 × 1000 = 50.00000000001` need rounding to stay integers.
- `nanoToUsd(nano)`: **only for display** (JSON responses, headers). We convert at the very end, once.

**Alternatives:** store cents (too coarse: a request can cost $0.0000013), use a decimal library (`decimal.js`, or MongoDB's `Decimal128` type: exact but slower and clumsier to aggregate), or store tokens only and compute cost at report time (then a later price change silently rewrites history; storing cost freezes the price at request time).

---

## 3. The usage row: `models/UsageLog.js`

First, the retention setting:

**`src/config/config.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -35,4 +35,6 @@ const envSchema = z.object({
   // How long to wait for a provider before giving up (ms).
   PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
+  // Usage logs older than this are deleted automatically (TTL index).
+  USAGE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
 });
 
```

**`.env.example`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -35,2 +35,5 @@ ENCRYPTION_KEY=replace-me-with-32-random-bytes-base64
 # Give up on a provider after this many milliseconds.
 PROVIDER_TIMEOUT_MS=30000
+
+# Usage logs older than this many days are deleted automatically.
+USAGE_RETENTION_DAYS=90
```

**`src/models/UsageLog.js`**

```js
// One row per /v1/chat attempt (success OR failure).
// This is the raw material for cost reports, the dashboard (M8), and
// debugging ("what happened to request X?").
import mongoose from 'mongoose';
import config from '../config/config.js';

const usageLogSchema = new mongoose.Schema(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    keyId: { type: mongoose.Schema.Types.ObjectId, ref: 'ApiKey', required: true },
    requestId: { type: String, required: true },
    model: { type: String }, // what the client asked for (may be invalid)
    provider: { type: String }, // who actually served it (null if never reached)
    status: { type: String, enum: ['success', 'error'], required: true },
    httpStatus: { type: Number, required: true },
    errorCode: { type: String }, // e.g. provider_timeout, validation_error
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    costNanoUsd: { type: Number, default: 0 }, // integer, see lib/cost.js
    latencyMs: { type: Number },
    stream: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

// The dashboard's most common question: "this project's usage in a time range".
// A compound index {projectId, createdAt} answers it without scanning other projects.
usageLogSchema.index({ projectId: 1, createdAt: -1 });

// TTL index: MongoDB deletes rows automatically once createdAt is older than
// the retention period, so the collection can't grow forever.
usageLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: config.USAGE_RETENTION_DAYS * 24 * 60 * 60 });

export const UsageLog = mongoose.model('UsageLog', usageLogSchema);
```

- One row per chat **attempt**, including failures. A report that only counts successes hides problems.
- `projectId`, `keyId`: who. `ref` documents what they point to.
- `requestId`: the same id as the `X-Request-Id` header and the error body: support can look up exactly what happened to a request.
- `model`: what the client **asked for** (may be invalid). `provider`: who actually served it (empty if we never reached a provider, e.g. a validation error).
- `status: 'success' | 'error'` plus `httpStatus` and `errorCode` (e.g. `provider_timeout`).
- Tokens, `costNanoUsd` (integer!), `latencyMs`, `stream`.
- `createdAt: { type: Date, default: Date.now }`: we set it ourselves instead of `timestamps: true`: a log row is never updated, so `updatedAt` would be wasted space on millions of rows.
- `{ versionKey: false }`: no `__v` field, same reason.
- `usageLogSchema.index({ projectId: 1, createdAt: -1 })`: the reports always ask "**this project**, **in this time range**". This compound index lets MongoDB jump straight to that project's rows in that range, instead of scanning everyone's.
- **TTL index:** `index({ createdAt: 1 }, { expireAfterSeconds: 90 days })`: MongoDB runs a background job (every ~60 s) that **deletes** rows whose `createdAt` is older than that. Logs can't grow forever, and old data is removed without writing any cleanup code. (Deletion is approximate: rows may live up to a minute or so past expiry.)

**Alternatives:** a time-series collection (MongoDB 5+ `timeseries` option: compresses well, but has limits on updates and indexes), or a dedicated analytics database like ClickHouse or TimescaleDB for billions of rows. A normal collection with the right indexes is plenty here.

---

## 4. Writing rows off the request path

### `src/services/usageRecorder.js`: the write-behind queue

**`src/services/usageRecorder.js`**

```js
// Writes usage logs OFF the request path, in batches ("write-behind").
//
// Why not just `await UsageLog.create(...)` in the route?
//   1. Latency: the client would wait for an extra DB write on every request.
//   2. Coupling: if Mongo is slow, every chat request becomes slow.
//   3. Throughput: one insertMany of 100 rows is far cheaper than 100 inserts.
//
// Trade-off: rows sit in memory for up to `flushIntervalMs`. If the process
// crashes hard, those rows are lost. For analytics that's acceptable; graceful
// shutdown calls stop(), which flushes what's left. (Budgets in M6 do NOT use
// this path: money checks must be exact and immediate, so they live in Redis.)
import { logger } from '../lib/logger.js';

/**
 * @param {object} opts
 * @param {import('mongoose').Model} opts.model   Mongoose model to insert into
 * @param {number} [opts.flushIntervalMs]          flush at least this often
 * @param {number} [opts.maxBatch]                 flush early when this many rows are waiting
 * @param {number} [opts.maxQueue]                 hard cap on memory: beyond this, drop oldest
 */
export function createUsageRecorder({ model, flushIntervalMs = 1000, maxBatch = 100, maxQueue = 10_000 }) {
  let queue = [];
  let flushing = null; // the in-flight flush promise, so flushes never overlap
  let dropped = 0;

  const timer = setInterval(() => void flush(), flushIntervalMs);
  timer.unref(); // never keep the process alive just for this timer

  function record(entry) {
    queue.push(entry);
    // Bounded queue: if Mongo is down for a long time we must not grow until
    // we run out of memory. Losing old analytics rows beats crashing.
    if (queue.length > maxQueue) {
      queue.shift();
      dropped++;
      if (dropped === 1 || dropped % 1000 === 0) logger.warn('usage queue full, dropping oldest rows', { dropped });
    }
    if (queue.length >= maxBatch) void flush();
  }

  async function flush() {
    if (flushing) return flushing; // join the running flush instead of starting another
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    flushing = (async () => {
      try {
        // ordered:false → one bad row doesn't stop the rest from being inserted.
        await model.insertMany(batch, { ordered: false });
      } catch (err) {
        // Put the batch back (at the front) to retry on the next tick, within the cap.
        queue = batch.concat(queue).slice(-maxQueue);
        logger.warn('usage flush failed, will retry', { rows: batch.length, name: err.name });
      } finally {
        flushing = null;
      }
    })();
    return flushing;
  }

  /** Stop the timer and write whatever is left (called on graceful shutdown). */
  async function stop() {
    clearInterval(timer);
    await flush();
    if (queue.length) await flush(); // rows that arrived during the last flush
  }

  return { record, flush, stop, size: () => queue.length };
}
```

The header comment lists the three reasons not to `await UsageLog.create(row)` inside the request: **latency** (the user waits for our bookkeeping), **coupling** (a slow database makes every chat slow), and **throughput** (one `insertMany` of 100 rows costs about the same as one insert).

The **trade-off** is stated honestly too: rows sit in memory for up to a second. A hard crash (power loss, `kill -9`) loses them. For analytics that's acceptable. For **money checks** it isn't, which is why budgets (M6) use Redis instead.

Line by line:

- `createUsageRecorder({ model, flushIntervalMs = 1000, maxBatch = 100, maxQueue = 10_000 })`: a factory. `model` is **injected**: tests pass a fake with an `insertMany` spy.
- `let queue = []`: rows waiting to be written.
- `let flushing = null`: the promise of the flush currently running, if any.
- `const timer = setInterval(() => void flush(), flushIntervalMs)`: flush every second. `void` says "I'm intentionally not awaiting this promise" (and keeps linters quiet).
- `timer.unref()`: a running interval normally keeps Node alive forever. `unref` lets the process exit (tests, scripts) without first stopping the recorder.
- `record(entry)`:
  - `queue.push(entry)`: instant.
  - **Bounded queue:** if MongoDB is down for an hour, an unbounded queue grows until the server runs out of memory and crashes, taking chat down with it. So above `maxQueue` (10,000) we `shift()` (drop) the **oldest** row and count drops. Logging only the 1st and every 1000th drop prevents log floods. "Losing old analytics beats crashing" is the design principle: **protect the main function** (serving chat) over the secondary one (logging).
  - `if (queue.length >= maxBatch) void flush()`: under heavy load, don't wait for the timer.
- `flush()`:
  - `if (flushing) return flushing`: **never run two flushes at once.** A second caller just waits for the running one. Without this, the timer and a full batch could both insert, and on errors both would put rows back: duplicates.
  - `const batch = queue; queue = [];`: **swap** the queue: new rows arriving during the insert go into the fresh array.
  - `model.insertMany(batch, { ordered: false })`: one round-trip for the whole batch. `ordered: false` = if one row is invalid, still insert the others (with `ordered: true`, MongoDB stops at the first bad row).
  - `catch`: the database failed. Put the batch **back at the front** (`batch.concat(queue)`), keep only the newest `maxQueue` (`.slice(-maxQueue)`), and retry next tick. Nothing is lost on a short outage.
  - `finally { flushing = null; }`: runs whether it succeeded or failed.
- `stop()`: stop the timer and flush. A second flush catches rows that arrived **during** the first one. Called on graceful shutdown.
- Returns `{ record, flush, stop, size }`: `size` is for tests.

**Alternatives:**

| Option | Trade-off |
|---|---|
| `await UsageLog.create(row)` in the handler | Simplest, never loses rows, but adds a DB write to every request's latency. |
| Fire-and-forget `UsageLog.create(row).catch(...)` per request | No latency, but one insert per request: 300 inserts/s at load. |
| **In-memory batch queue (ours)** | No latency, efficient, bounded. Loses ≤1 s of rows on a hard crash. |
| A real message queue (Redis Streams, Kafka, RabbitMQ) | Durable, survives crashes, lets other services consume the events. Another system to run. The natural next step at scale. |

### Flush on shutdown: `server.js` and `app.js`

**`src/server.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -33,4 +33,6 @@ async function start() {
 
     server.close(async () => {
+      // Write buffered usage rows BEFORE closing Mongo.
+      await app.locals.usageRecorder.stop().catch(() => {});
       await Promise.allSettled([disconnectMongo(), disconnectRedis()]);
       logger.info('shutdown complete');
```

- The recorder must flush **before** Mongo is disconnected, or the last second of rows is lost on every deploy. Order matters: `server.close` (finish requests) → `recorder.stop()` (write rows) → close databases. `.catch(() => {})`: a failure here must not stop the shutdown.

**`src/app.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -15,4 +15,6 @@ import { isMongoReady } from './config/db.js';
 import { isRedisReady } from './config/redis.js';
 import { createProviders } from './providers/index.js';
+import { createUsageRecorder } from './services/usageRecorder.js';
+import { UsageLog } from './models/UsageLog.js';
 
 export function createApp({
@@ -20,6 +22,9 @@ export function createApp({
   adminKey = config.ADMIN_API_KEY,
   providers = createProviders(),
+  usageRecorder = createUsageRecorder({ model: UsageLog }),
 } = {}) {
   const app = express();
+  // server.js flushes this on shutdown.
+  app.locals.usageRecorder = usageRecorder;
 
   // Don't advertise "X-Powered-By: Express" to attackers.
@@ -33,5 +38,5 @@ export function createApp({
   app.use(healthRouter(checks));
   app.use('/admin', adminRouter({ adminKey }));
-  app.use('/v1', v1Router({ providers }));
+  app.use('/v1', v1Router({ providers, usageRecorder }));
 
   app.use(notFound);
```

- `usageRecorder = createUsageRecorder({ model: UsageLog })`: injectable; tests pass a recorder with a 60 s interval and flush it themselves.
- `app.locals.usageRecorder = usageRecorder`: `app.locals` is a place to hang app-wide values. `server.js` only has the `app`, so this is how it reaches the recorder at shutdown.

---

## 5. Tracking every request

### 5.1 `src/middleware/trackUsage.js`

**`src/middleware/trackUsage.js`**

```js
// Records one usage row per request, whatever the outcome.
//
// It hooks the response's 'close' event, which fires exactly once when the
// response is done: sent successfully, failed with an error, or the client
// hung up. So successes, validation errors, provider failures and disconnects
// are all logged by this one piece of code, instead of try/catch in every route.
//
// Handlers (and the error handler) leave facts in res.locals:
//   res.locals.model / .provider / .usage / .stream   set by the chat route
//   res.locals.errorCode                               set by errorHandler
import { getModel } from '../providers/catalog.js';
import { costNanoUsd } from '../lib/cost.js';

export function trackUsage(recorder) {
  return (req, res, next) => {
    const started = performance.now();

    res.once('close', () => {
      if (!req.auth) return; // unauthenticated requests have no project to bill
      const l = res.locals;
      const usage = l.usage ?? { promptTokens: 0, completionTokens: 0 };
      const modelId = l.model ?? (typeof req.body?.model === 'string' ? req.body.model.slice(0, 100) : undefined);
      // A disconnect before we finished counts as an error even if the status was 200.
      const ok = res.statusCode < 400 && !l.errorCode && res.writableFinished;

      recorder.record({
        projectId: req.auth.projectId,
        keyId: req.auth.keyId,
        requestId: req.id,
        model: modelId,
        provider: l.provider,
        status: ok ? 'success' : 'error',
        httpStatus: res.statusCode,
        errorCode: l.errorCode ?? (res.writableFinished ? undefined : 'client_disconnected'),
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.promptTokens + usage.completionTokens,
        costNanoUsd: costNanoUsd(getModel(modelId)?.price, usage),
        latencyMs: Math.round(performance.now() - started),
        stream: Boolean(l.stream),
        createdAt: new Date(),
      });
    });
    next();
  };
}
```

**The trick:** instead of logging in the success path **and** in every `catch` **and** in the error handler, we listen for the response's **`'close'`** event, which fires **exactly once** when the response is over, however it ended: sent successfully, sent as an error, or the client hung up. One place logs everything.

How the pieces leave information for it: the handler and error handler write facts into **`res.locals`**, an object Express provides on every response for exactly this ("data for later in this request"):

- the chat handler sets `res.locals.model`, `.provider`, `.usage` (and later `.stream`, `.fallbackFrom`);
- the error handler sets `res.locals.errorCode`.

Line by line:

- `const started = performance.now()`: start the clock as early as possible in the chain.
- `res.once('close', () => { ... })`: `once` = the listener removes itself after firing.
- `if (!req.auth) return`: no valid key = no project to bill. (Otherwise anyone could fill our database with junk rows by sending bad keys.)
- `l.usage ?? { promptTokens: 0, completionTokens: 0 }`: failed requests used no tokens.
- `modelId`: from `res.locals.model` if the chat reached that point, otherwise what the client sent in the body, **if it's a string**, cut to 100 characters (raw client input: never trust its type or size).
- `const ok = res.statusCode < 400 && !l.errorCode && res.writableFinished`:
  - `res.writableFinished` is `true` only if we **finished** sending the response. If the client disconnected mid-way, the status may still say 200, but it wasn't a success.
- `errorCode: l.errorCode ?? (res.writableFinished ? undefined : 'client_disconnected')`.
- `costNanoUsd: costNanoUsd(getModel(modelId)?.price, usage)`: priced from the catalog at the moment of the request.
- `latencyMs`: total time, including our own middleware.
- `recorder.record({...})`: into the memory queue.

### 5.2 Small changes that feed it

**`src/middleware/errorHandler.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -39,4 +39,7 @@ export function errorHandler(err, req, res, next) {
   }
 
+  // Let the usage tracker know how this request ended.
+  res.locals.errorCode = code;
+
   const body = { code, message, requestId: req.id };
   if (details !== undefined) body.details = details;
```

- `res.locals.errorCode = code`: so the tracker records **why** a request failed.

**`src/services/chat.service.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -31,6 +31,7 @@ export function toProviderRequest(model, body) {
  * @returns {Promise<{ result, model, latencyMs }>}
  */
-export async function runChat({ providers, body, signal, requestId }) {
+export async function runChat({ providers, body, signal, requestId, onResolved }) {
   const { model, adapter } = resolveModel(providers, body.model);
+  onResolved?.(model); // lets the caller record model/provider even if the call fails
   const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;
 
```

- `onResolved?.(model)`: a **callback** called as soon as the model is resolved, **before** calling the provider. If the provider call then fails, the route has already stored `model` and `provider` in `res.locals`, so the error row still says "gemini failed", not "unknown". `?.()` calls it only if it was passed.

### 5.3 The chat route

**`src/routes/v1.routes.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -7,4 +7,8 @@ import { AppError } from '../lib/errors.js';
 import { listModels } from '../providers/catalog.js';
 import { runChat, toChatCompletion } from '../services/chat.service.js';
+import { trackUsage } from '../middleware/trackUsage.js';
+import { costNanoUsd, nanoToUsd } from '../lib/cost.js';
+import { rangeQuery } from '../schemas/common.js';
+import { summarizeUsage } from '../services/usage.service.js';
 
 /** An AbortSignal that fires if the client hangs up before we answer. */
@@ -20,5 +24,5 @@ function clientGoneSignal(res) {
 }
 
-export function v1Router({ providers }) {
+export function v1Router({ providers, usageRecorder }) {
   const router = Router();
   router.use(authKey);
@@ -38,11 +42,29 @@ export function v1Router({ providers }) {
   });
 
-  router.post('/chat', requireScope('chat'), validate({ body: chatBody }), async (req, res) => {
+  // A client can see its OWN project's usage (never another project's:
+  // the project id comes from the authenticated key, not from the URL).
+  router.get('/usage', validate({ query: rangeQuery }), async (req, res) => {
+    res.json(await summarizeUsage(req.auth.projectId, req.valid.query));
+  });
+
+  // trackUsage goes BEFORE validation so even rejected requests are logged.
+  router.post('/chat', trackUsage(usageRecorder), requireScope('chat'), validate({ body: chatBody }), async (req, res) => {
     const body = req.valid.body;
     if (body.stream) {
       throw new AppError(400, 'streaming_not_supported', 'Streaming is not supported yet; omit "stream"');
     }
-    const out = await runChat({ providers, body, signal: clientGoneSignal(res), requestId: req.id });
+    const out = await runChat({
+      providers,
+      body,
+      signal: clientGoneSignal(res),
+      requestId: req.id,
+      onResolved: (m) => {
+        res.locals.model = m.id;
+        res.locals.provider = m.provider;
+      },
+    });
+    res.locals.usage = out.result.usage; // for the usage tracker
     res.set('X-Gateway-Provider', out.model.provider);
+    res.set('X-Gateway-Cost-Usd', nanoToUsd(costNanoUsd(out.model.price, out.result.usage)).toFixed(9));
     res.set('X-Gateway-Latency-Ms', String(out.latencyMs));
     res.json(toChatCompletion(out));
```

- `trackUsage(usageRecorder)` is the **first** middleware on `/chat`, **before** `requireScope` and `validate`, so rejected requests (403, 400) are logged too.
- `onResolved: (m) => { res.locals.model = m.id; res.locals.provider = m.provider; }`.
- `res.locals.usage = out.result.usage`: the tokens.
- `X-Gateway-Cost-Usd`: the cost of this request, with 9 decimals (nano precision), so a developer sees the price of every call immediately.
- `GET /v1/usage`: **the project id comes from `req.auth`, never from the URL.** If it came from `?projectId=...`, any client could read any other project's usage just by changing the id: a classic vulnerability called **IDOR** (Insecure Direct Object Reference). Taking it from the authenticated key makes that impossible.

---

## 6. Usage reports

### 6.1 Query schemas: `schemas/common.js`

**`src/schemas/common.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -12,2 +12,17 @@ export const listQuery = z.object({
   limit: z.coerce.number().int().min(1).max(100).default(50),
 });
+
+const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;
+
+// ?from=2026-12-01&to=2026-12-18 (ISO dates). Both optional; default is the last 30 days.
+export const rangeQuery = z
+  .object({
+    from: z.coerce.date().optional(),
+    to: z.coerce.date().optional(),
+  })
+  .refine((q) => !q.from || !q.to || q.from < q.to, { message: '"from" must be before "to"' })
+  .refine((q) => !q.from || !q.to || q.to - q.from <= MAX_RANGE_MS, { message: 'range can be at most 366 days' });
+
+export const usageLogsQuery = listQuery.extend({
+  status: z.enum(['success', 'error']).optional(),
+});
```

- `rangeQuery`: `?from=2026-12-01&to=2026-12-18`. `z.coerce.date()` turns the string into a `Date` (invalid dates fail).
- Two `.refine` rules: `from` before `to`, and at most 366 days. Without a cap, someone could ask for 10 years and make the database scan everything.
- `usageLogsQuery = listQuery.extend({ status })`: `.extend` adds fields to an existing Zod object schema: `limit` + an optional `status` filter.

### 6.2 `src/services/usage.service.js`: the aggregation pipeline

**`src/services/usage.service.js`**

```js
// Usage reports: "how many requests, tokens and dollars did project X use?"
//
// Computed with a MongoDB AGGREGATION PIPELINE: the database filters, groups
// and sums the rows itself and returns a few summary documents, instead of
// shipping thousands of rows to Node to be added up in JavaScript.
import mongoose from 'mongoose';
import { UsageLog } from '../models/UsageLog.js';
import { nanoToUsd } from '../lib/cost.js';
import { getProjectOrThrow } from './projects.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default window: the last 30 days. */
export function resolveRange({ from, to } = {}) {
  const end = to ?? new Date();
  const start = from ?? new Date(end.getTime() - 30 * DAY_MS);
  return { from: start, to: end };
}

function shape(g) {
  return {
    requests: g.requests,
    errors: g.errors,
    promptTokens: g.promptTokens,
    completionTokens: g.completionTokens,
    totalTokens: g.promptTokens + g.completionTokens,
    costUsd: nanoToUsd(g.costNanoUsd),
    avgLatencyMs: g.requests ? Math.round(g.latencySum / g.requests) : 0,
  };
}

export async function summarizeUsage(projectId, range) {
  await getProjectOrThrow(projectId); // 404 for unknown projects
  const { from, to } = resolveRange(range);

  const groups = await UsageLog.aggregate([
    // 1. $match FIRST so the {projectId, createdAt} index is used and only
    //    this project's rows in this window flow through the pipeline.
    { $match: { projectId: new mongoose.Types.ObjectId(projectId), createdAt: { $gte: from, $lt: to } } },
    // 2. $group: one output document per model, with running sums.
    {
      $group: {
        _id: '$model',
        requests: { $sum: 1 },
        errors: { $sum: { $cond: [{ $eq: ['$status', 'error'] }, 1, 0] } },
        promptTokens: { $sum: '$promptTokens' },
        completionTokens: { $sum: '$completionTokens' },
        costNanoUsd: { $sum: '$costNanoUsd' },
        latencySum: { $sum: { $ifNull: ['$latencyMs', 0] } },
      },
    },
    // 3. Most expensive models first.
    { $sort: { costNanoUsd: -1, requests: -1 } },
  ]);

  // Grand totals = sum of the per-model groups (sums in integer nano-USD, converted once).
  const total = groups.reduce(
    (t, g) => {
      for (const k of ['requests', 'errors', 'promptTokens', 'completionTokens', 'costNanoUsd', 'latencySum']) t[k] += g[k];
      return t;
    },
    { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, costNanoUsd: 0, latencySum: 0 },
  );

  return {
    projectId,
    from,
    to,
    totals: shape(total),
    byModel: groups.map((g) => ({ model: g._id ?? null, ...shape(g) })),
  };
}

export async function listUsageLogs(projectId, { limit = 50, status } = {}) {
  await getProjectOrThrow(projectId);
  const filter = { projectId };
  if (status) filter.status = status;
  const rows = await UsageLog.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map(({ _id, projectId: p, keyId, costNanoUsd, ...rest }) => ({
    id: String(_id),
    projectId: String(p),
    keyId: String(keyId),
    ...rest,
    costUsd: nanoToUsd(costNanoUsd),
  }));
}
```

**What's an aggregation pipeline?** A list of **stages**. Documents flow through them in order, like an assembly line, and each stage transforms the stream: `$match` (filter), `$group` (combine into totals), `$sort`, and many more. The **database** does all the work and returns a handful of summary documents. The alternative, fetching 100,000 rows into Node and adding them in a loop, moves megabytes over the network and burns our CPU.

- `resolveRange({ from, to })`: defaults to the last 30 days ending now.
- `shape(g)`: turns a raw group into the response: adds `totalTokens`, converts nano → USD **once**, computes average latency (guarding against division by zero).
- `summarizeUsage(projectId, range)`:
  1. `getProjectOrThrow` → 404 for unknown projects (instead of a misleading "0 usage").
  2. **`$match` first**: `projectId` (converted to an `ObjectId`, because `aggregate` does **not** auto-convert strings like `find` does) and `createdAt` in `[from, to)`. Putting `$match` first lets MongoDB use the `{projectId, createdAt}` index, so only this project's rows in this window enter the pipeline.
  3. **`$group`** by `'$model'` (the `$` means "the value of field `model`"):
     - `requests: { $sum: 1 }`: add 1 per row = count.
     - `errors: { $sum: { $cond: [{ $eq: ['$status', 'error'] }, 1, 0] } }`: `$cond` is an if/else: 1 if the status is error, otherwise 0. Summing that counts errors.
     - token and cost sums; `latencySum` with `$ifNull` (rows without latency count as 0).
  4. **`$sort`**: most expensive first, then most requests.
  - The **grand total** is the sum of the per-model groups, computed in JS (there are only a few groups). *Alternative:* a `$facet` stage computing both in one query; M8 uses `$facet`.
- `listUsageLogs`: raw rows, newest first, optional status filter. The destructuring `({ _id, projectId: p, keyId, costNanoUsd, ...rest })` pulls out the fields that need converting and keeps the rest unchanged in `rest`.

### 6.3 Admin routes

**`src/routes/admin.routes.js`** (changes from M2 to M3: `+` lines added, `-` lines removed)

```diff
@@ -4,5 +4,5 @@ import { Router } from 'express';
 import { adminAuth } from '../middleware/adminAuth.js';
 import { validate } from '../middleware/validate.js';
-import { idParams, listQuery } from '../schemas/common.js';
+import { idParams, listQuery, rangeQuery, usageLogsQuery } from '../schemas/common.js';
 import {
   createProjectBody,
@@ -15,4 +15,5 @@ import * as projects from '../services/projects.service.js';
 import * as keys from '../services/apiKeys.service.js';
 import * as providerKeys from '../services/providerKeys.service.js';
+import * as usage from '../services/usage.service.js';
 import { AppError } from '../lib/errors.js';
 
@@ -67,4 +68,18 @@ export function adminRouter({ adminKey }) {
   });
 
+  // ---- usage ----
+
+  router.get('/projects/:id/usage', validate({ params: idParams, query: rangeQuery }), async (req, res) => {
+    res.json(await usage.summarizeUsage(req.valid.params.id, req.valid.query));
+  });
+
+  router.get(
+    '/projects/:id/usage/logs',
+    validate({ params: idParams, query: usageLogsQuery }),
+    async (req, res) => {
+      res.json({ data: await usage.listUsageLogs(req.valid.params.id, req.valid.query) });
+    },
+  );
+
   // ---- provider keys (the gateway's own Gemini/Groq keys) ----
   // Responses only ever contain a masked hint ("…a1B2"), never the key.
```

---

## 7. Tests

**`tests/cost.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { costNanoUsd, nanoToUsd } from '../src/lib/cost.js';

describe('cost', () => {
  it('prices input and output tokens separately, in integer nano-USD', () => {
    // $0.10 in / $0.40 out per 1M tokens
    const price = { input: 0.1, output: 0.4 };
    expect(costNanoUsd(price, { promptTokens: 1000, completionTokens: 500 })).toBe(100_000 + 200_000);
    expect(Number.isInteger(costNanoUsd({ input: 0.33, output: 0.71 }, { promptTokens: 7, completionTokens: 3 }))).toBe(true);
  });

  it('1M tokens at the list price costs exactly the list price', () => {
    expect(nanoToUsd(costNanoUsd({ input: 0.25, output: 1.5 }, { promptTokens: 1e6, completionTokens: 0 }))).toBe(0.25);
    expect(nanoToUsd(costNanoUsd({ input: 0.25, output: 1.5 }, { promptTokens: 0, completionTokens: 1e6 }))).toBe(1.5);
  });

  it('is free for the mock model and for missing prices', () => {
    expect(costNanoUsd({ input: 0, output: 0 }, { promptTokens: 10, completionTokens: 10 })).toBe(0);
    expect(costNanoUsd(undefined, { promptTokens: 10 })).toBe(0);
  });

  it('integer sums do not drift the way floats do', () => {
    const perCall = costNanoUsd({ input: 0.1, output: 0.2 }, { promptTokens: 1, completionTokens: 1 });
    let total = 0;
    for (let i = 0; i < 1_000_000; i++) total += perCall;
    expect(total).toBe(300_000_000); // exactly $0.30
  });
});
```

Proves the money math: input and output priced separately; **1 million tokens at the list price = exactly the list price**; free when there's no price; and the float-drift problem: adding the same small cost a million times in integers gives the exact answer, which floats don't.

**`tests/usageRecorder.test.js`**

```js
import { describe, it, expect, vi } from 'vitest';
import { createUsageRecorder } from '../src/services/usageRecorder.js';

// A fake Mongoose model: we only need insertMany.
const fakeModel = (impl = async () => {}) => ({ insertMany: vi.fn(impl) });

describe('usage recorder (write-behind)', () => {
  it('does not write on record(); writes the batch on flush()', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({ n: 1 });
    rec.record({ n: 2 });
    expect(model.insertMany).not.toHaveBeenCalled();
    await rec.flush();
    expect(model.insertMany).toHaveBeenCalledTimes(1);
    expect(model.insertMany.mock.calls[0][0]).toEqual([{ n: 1 }, { n: 2 }]);
    expect(model.insertMany.mock.calls[0][1]).toEqual({ ordered: false });
    await rec.stop();
  });

  it('flushes early once maxBatch rows are waiting', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000, maxBatch: 3 });
    rec.record({}); rec.record({});
    expect(model.insertMany).not.toHaveBeenCalled();
    rec.record({});
    await vi.waitFor(() => expect(model.insertMany).toHaveBeenCalledTimes(1));
    await rec.stop();
  });

  it('flushes on a timer', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 20 });
    rec.record({ n: 1 });
    await vi.waitFor(() => expect(model.insertMany).toHaveBeenCalled());
    await rec.stop();
  });

  it('keeps rows and retries when the database fails', async () => {
    let fail = true;
    const model = fakeModel(async () => { if (fail) throw new Error('mongo down'); });
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({ n: 1 });
    await rec.flush();
    expect(rec.size()).toBe(1); // still queued
    fail = false;
    await rec.flush();
    expect(rec.size()).toBe(0);
    expect(model.insertMany).toHaveBeenCalledTimes(2);
    await rec.stop();
  });

  it('caps the queue so a long outage cannot exhaust memory (drops oldest)', async () => {
    const model = fakeModel(async () => { throw new Error('down'); });
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000, maxBatch: 1000, maxQueue: 3 });
    for (let n = 1; n <= 5; n++) rec.record({ n });
    expect(rec.size()).toBe(3);
    model.insertMany.mockImplementation(async () => {});
    await rec.flush();
    expect(model.insertMany.mock.calls.at(-1)[0]).toEqual([{ n: 3 }, { n: 4 }, { n: 5 }]);
    await rec.stop();
  });

  it('never runs two flushes at once', async () => {
    let release;
    const model = fakeModel(() => new Promise((r) => { release = r; }));
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({});
    const a = rec.flush();
    const b = rec.flush();
    release();
    await Promise.all([a, b]);
    expect(model.insertMany).toHaveBeenCalledTimes(1);
    await rec.stop();
  });

  it('stop() writes whatever is left', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({ last: true });
    await rec.stop();
    expect(model.insertMany).toHaveBeenCalledWith([{ last: true }], { ordered: false });
  });
});
```

The recorder with a **fake model** (`{ insertMany: vi.fn() }`), no database:

- `record` doesn't write; `flush` writes one batch.
- `maxBatch` triggers an early flush. `vi.waitFor(() => expect(...))` retries the assertion until it passes or times out: needed because the flush is asynchronous.
- the timer flushes on its own;
- a **failing** database keeps the rows and retries them;
- the queue cap drops the **oldest** rows;
- **two flushes never overlap** (a slow fake insert + a second `flush()` call → still one `insertMany` in flight);
- `stop()` writes what's left.

**`tests/usage.tracking.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { createUsageRecorder } from '../src/services/usageRecorder.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const recorder = createUsageRecorder({ model: UsageLog, flushIntervalMs: 60_000 });

const geminiFetch = async () =>
  new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 },
  }), { status: 200 });

const app = createApp({
  checks: {},
  usageRecorder: recorder,
  providers: { mock: createMockProvider(), gemini: createGeminiProvider({ timeoutMs: 1000, fetchImpl: geminiFetch }) },
});
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);

let project, key;
const chat = (body, k = key.key) => request(app).post('/v1/chat').set('Authorization', `Bearer ${k}`).send(body);

/** Wait until n rows were queued (the 'close' event can fire just after the client gets the response), then write them. */
async function flushed(n) {
  await vi.waitFor(() => expect(recorder.size()).toBeGreaterThanOrEqual(n));
  await recorder.flush();
  return UsageLog.find().sort({ createdAt: 1 }).lean();
}

beforeAll(connectTestDb);
afterAll(async () => { await recorder.stop(); await disconnectTestDb(); });
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
  ({ body: project } = await admin('post', '/admin/projects').send({ name: 'bot' }));
  ({ body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
});

describe('usage tracking on /v1/chat', () => {
  it('logs a successful mock call with tokens and zero cost', async () => {
    const res = await chat({ model: 'mock-1', messages: [{ role: 'user', content: 'hello' }] });
    expect(res.status).toBe(200);
    const [row] = await flushed(1);
    expect(row).toMatchObject({
      requestId: res.headers['x-request-id'],
      model: 'mock-1',
      provider: 'mock',
      status: 'success',
      httpStatus: 200,
      promptTokens: res.body.usage.prompt_tokens,
      completionTokens: res.body.usage.completion_tokens,
      totalTokens: res.body.usage.total_tokens,
      costNanoUsd: 0,
      stream: false,
    });
    expect(String(row.projectId)).toBe(project.id);
    expect(String(row.keyId)).toBe(key.id);
    expect(row.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('prices a Gemini call from the catalog and returns the cost header', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'stored-gemini-key-123' });
    const res = await chat({ model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(200);
    // 1000 in × $0.10/1M + 500 out × $0.40/1M = $0.0001 + $0.0002 = $0.0003
    expect(res.headers['x-gateway-cost-usd']).toBe('0.000300000');
    const [row] = await flushed(1);
    expect(row.costNanoUsd).toBe(300_000);
  });

  it('logs failures too: validation errors and provider errors', async () => {
    await chat({ model: 'mock-1', messages: [] }); // 400 validation_error
    await chat({ model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'x' }] }); // 503 no key
    const rows = await flushed(2);
    expect(rows.map((r) => [r.status, r.httpStatus, r.errorCode])).toEqual([
      ['error', 400, 'validation_error'],
      ['error', 503, 'provider_not_configured'],
    ]);
    expect(rows[1].provider).toBe('gemini'); // resolved before failing
    expect(rows[1].costNanoUsd).toBe(0);
  });

  it('does not log unauthenticated requests (no project to bill)', async () => {
    await request(app).post('/v1/chat').send({ model: 'mock-1' });
    await new Promise((r) => setTimeout(r, 50));
    expect(recorder.size()).toBe(0);
  });
});
```

The real app + real MongoDB + a recorder with a 60 s interval (so the test controls when it flushes: wait until `size()` reaches n, then `flush()`):

- a successful mock call logs a row with tokens and **zero** cost;
- a (fake) Gemini call is priced from the catalog, and the `X-Gateway-Cost-Usd` header matches;
- **failures are logged too**: a validation error and a provider error each leave an error row with the right `errorCode`;
- an unauthenticated request leaves **no** row.

**`tests/usage.reports.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { createUsageRecorder } from '../src/services/usageRecorder.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const recorder = createUsageRecorder({ model: UsageLog, flushIntervalMs: 60_000 });
const app = createApp({ checks: {}, usageRecorder: recorder });
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);

let project, other, key;
const DAY = 24 * 60 * 60 * 1000;

function row(projectId, overrides = {}) {
  return {
    projectId,
    keyId: new mongoose.Types.ObjectId(),
    requestId: 'r',
    model: 'gemini-2.5-flash-lite',
    provider: 'gemini',
    status: 'success',
    httpStatus: 200,
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    costNanoUsd: 30_000,
    latencyMs: 200,
    createdAt: new Date(),
    ...overrides,
  };
}

beforeAll(connectTestDb);
afterAll(async () => { await recorder.stop(); await disconnectTestDb(); });
beforeEach(async () => {
  await clearTestDb();
  ({ body: project } = await admin('post', '/admin/projects').send({ name: 'bot' }));
  ({ body: other } = await admin('post', '/admin/projects').send({ name: 'other' }));
  ({ body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
  await UsageLog.insertMany([
    row(project.id),
    row(project.id, { latencyMs: 400 }),
    row(project.id, { status: 'error', httpStatus: 504, errorCode: 'provider_timeout', promptTokens: 0, completionTokens: 0, totalTokens: 0, costNanoUsd: 0, latencyMs: 0 }),
    row(project.id, { model: 'mock-1', provider: 'mock', costNanoUsd: 0, latencyMs: 0 }),
    row(project.id, { createdAt: new Date(Date.now() - 40 * DAY) }), // outside the default 30-day window
    row(other.id, { costNanoUsd: 999_999 }), // another project: must never be counted
  ]);
});

describe('GET /admin/projects/:id/usage', () => {
  it('aggregates totals and per-model numbers for the last 30 days', async () => {
    const res = await admin('get', `/admin/projects/${project.id}/usage`);
    expect(res.status).toBe(200);
    expect(res.body.totals).toEqual({
      requests: 4,
      errors: 1,
      promptTokens: 300,
      completionTokens: 150,
      totalTokens: 450,
      costUsd: 0.00006,
      avgLatencyMs: 150,
    });
    expect(res.body.byModel.map((m) => [m.model, m.requests, m.costUsd])).toEqual([
      ['gemini-2.5-flash-lite', 3, 0.00006],
      ['mock-1', 1, 0],
    ]);
  });

  it('respects from/to', async () => {
    const from = new Date(Date.now() - 50 * DAY).toISOString();
    const to = new Date(Date.now() - 35 * DAY).toISOString();
    const res = await admin('get', `/admin/projects/${project.id}/usage?from=${from}&to=${to}`);
    expect(res.body.totals.requests).toBe(1);
  });

  it('validates the range and the project', async () => {
    expect((await admin('get', `/admin/projects/${project.id}/usage?from=2026-12-10&to=2026-12-01`)).status).toBe(400);
    expect((await admin('get', `/admin/projects/${project.id}/usage?from=2020-01-01&to=2026-01-01`)).status).toBe(400);
    expect((await admin('get', `/admin/projects/${project.id}/usage?from=banana`)).status).toBe(400);
    expect((await admin('get', `/admin/projects/${new mongoose.Types.ObjectId()}/usage`)).status).toBe(404);
  });
});

describe('GET /admin/projects/:id/usage/logs', () => {
  it('lists recent rows newest first, filterable by status', async () => {
    const all = await admin('get', `/admin/projects/${project.id}/usage/logs?limit=2`);
    expect(all.body.data).toHaveLength(2);
    const errors = await admin('get', `/admin/projects/${project.id}/usage/logs?status=error`);
    expect(errors.body.data).toHaveLength(1);
    expect(errors.body.data[0]).toMatchObject({ errorCode: 'provider_timeout', costUsd: 0, projectId: project.id });
    expect(errors.body.data[0].costNanoUsd).toBeUndefined();
  });
});

describe('GET /v1/usage', () => {
  it("shows a client only its own project's usage", async () => {
    const res = await request(app).get('/v1/usage').set('Authorization', `Bearer ${key.key}`);
    expect(res.status).toBe(200);
    expect(res.body.projectId).toBe(project.id);
    expect(res.body.totals.requests).toBe(4); // not other's 999_999 row
  });
});
```

Seeds rows directly with `UsageLog.insertMany` (fast, precise control over dates and costs), then checks: totals and per-model numbers; `from`/`to` filtering; bad ranges and unknown projects; raw logs newest first with a status filter; and the **IDOR** check: a client only ever sees its **own** project's usage via `/v1/usage`.

```bash
npm run test:run
```

---

## 8. Run it yourself

```bash
# a few chats
for i in 1 2 3; do
  curl -s localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
    -d '{"model":"mock-1","messages":[{"role":"user","content":"hi"}]}' > /dev/null
done
# one failure
curl -s localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{"model":"nope","messages":[{"role":"user","content":"hi"}]}'

# client's own view
curl -s localhost:3000/v1/usage -H "Authorization: Bearer $KEY"
# {"projectId":"...","totals":{"requests":4,"errors":1,...},"byModel":[{"model":"mock-1",...},{"model":"nope",...}]}

# admin view, raw rows
curl -s "localhost:3000/admin/projects/$PROJECT/usage/logs?limit=5" -H "Authorization: Bearer $ADMIN"
```

Also look at the headers of a real Gemini call (`curl -si ...`): `X-Gateway-Cost-Usd: 0.000001300`.

Watch write-behind happen: make a request and **immediately** query Mongo: the row may not be there yet; a second later it is.

```bash
docker compose exec mongo mongosh llm_gateway --eval "db.usagelogs.find().sort({createdAt:-1}).limit(1).toArray()"
docker compose exec mongo mongosh llm_gateway --eval "db.usagelogs.getIndexes()"   # see the TTL index
```

---

## 9. Commits

```text
feat(usage): add UsageLog model with TTL retention and integer nano-USD cost calculation
feat(usage): add batched write-behind usage recorder with bounded queue and retry
feat(usage): record every chat outcome via trackUsage middleware, with cost header and shutdown flush
feat(usage): add usage summary (aggregation pipeline) and logs endpoints for admins and clients
```

**Next:** [Chapter 5 · M4: Streaming](05-M4-streaming.md)
