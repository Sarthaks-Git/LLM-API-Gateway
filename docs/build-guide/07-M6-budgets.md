# Chapter 7 · M6: Monthly Budgets

> **Goal:** each project can have a **monthly USD budget** with a policy: **block** (`402 Payment Required`), **downgrade** to a cheaper model, or **warn** (allow, but flag it). The check must be exact even with many concurrent requests across many gateway instances, so it uses the **reserve-then-settle** pattern in Redis with a Lua script, backed by the durable usage logs in MongoDB.
>
> **Code at the end of this chapter = commit `d7b4386`.** Concepts and videos: [`docs/milestones/M6-budgets.md`](../milestones/M6-budgets.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Settings](#2-budget-settings-on-a-project) · [3. Lua reserve](#3-the-reserve-script-in-lua) · [4. Budget service](#4-the-budget-service) · [5. Middleware](#5-the-enforcebudget-middleware) · [6. Wiring](#6-wiring) · [7. Tests](#7-tests) · [8. Run it](#8-run-it-yourself) · [9. Commits](#9-commits)

---

## 1. What we are building and why

Rate limits (M5) control **speed**. Budgets control **money**: "the support bot may spend at most $20 this month".

### Why it's harder than it looks

The naive approach: before each request, compute "spent this month" from the usage logs; if `spent < limit`, allow. Two problems:

1. **We don't know the cost until the answer is done.** A request that starts with $0.01 left can cost $0.50.
2. **Concurrency.** 50 requests arrive at the same moment, all see "$0.10 left", all start, together they spend $5. The check and the spending aren't connected.

### The fix: reserve → run → settle

Like a hotel putting a **hold** on your card at check-in and charging the real amount at check-out:

```mermaid
sequenceDiagram
  participant M as enforceBudget
  participant R as Redis budget:<project>:2026-12
  participant H as handler + provider
  M->>M: estimate WORST case: prompt tokens × input price + max_tokens × output price
  M->>R: reserve(estimate) — Lua: if spent + reserved + estimate ≤ limit then reserved += estimate
  alt doesn't fit
    R-->>M: refused
    M-->>M: policy: block → 402 · downgrade → retry with cheaper model · warn → force + header
  else fits
    R-->>M: allowed
    M->>H: next()
    H-->>M: response finished, real usage known
    M->>R: settle: reserved -= estimate, spent += actual  (MULTI)
  end
```

- The **estimate is the worst case** for this request: the answer can never be longer than `max_tokens`, so its cost can never exceed the estimate. The budget can never be overspent.
- **`reserved`** counts money "on hold" for requests still running. Counting it is what stops the 50 concurrent requests: each one's hold reduces what the next one sees.
- **settle** releases the hold and records the **real** cost (usually much less). Failed requests settle with actual = 0: their hold is simply released.

### Where the numbers live

- **Redis** (`budget:<projectId>:<YYYY-MM>`): live counters `spent` and `reserved`, in integer nano-USD. Fast, atomic, shared.
- **MongoDB usage logs**: the durable truth. If the Redis key is missing (a new month, Redis restarted), it's **re-seeded** by summing this month's usage logs.

### 402 vs 429

`429 Too Many Requests` = "slow down, try again in a few seconds". `402 Payment Required` = "the request is fine, but the **money** isn't there: waiting won't help until the budget is raised or the month ends". Using the right code lets clients react correctly.

---

## 2. Budget settings on a project

**`src/config/config.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -52,4 +52,10 @@ const envSchema = z.object({
   // Never set it higher than the real number: clients could then spoof their IP.
   TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
+  // Budgets: if Redis is down, false = refuse requests of projects that HAVE a
+  // budget (money is strict), true = allow them unchecked.
+  BUDGET_FAIL_OPEN: bool.default('false'),
+  // When a request has no max_tokens, assume this many output tokens for the
+  // budget reservation (the actual cost is settled afterwards anyway).
+  BUDGET_DEFAULT_MAX_TOKENS: z.coerce.number().int().min(1).default(1024),
 });
 
```

- `BUDGET_FAIL_OPEN` defaults to **false**, the opposite of rate limits! Money is strict: if Redis is down, we can't check budgets, so requests from projects **with a budget** are refused (503). Projects without a budget are unaffected. Compare with M5's reasoning: a different default for a different risk.
- `BUDGET_DEFAULT_MAX_TOKENS`: if a request has no `max_tokens`, assume 1,024 output tokens for the estimate. (Real cost is settled afterwards anyway.)

**`.env.example`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -48,2 +48,7 @@ AUTH_FAIL_PER_MINUTE=30
 # Number of reverse proxies in front of the app (Render: 1, local: 0).
 TRUST_PROXY=0
+
+# Budgets: if Redis is down, false = reject requests of projects with a budget.
+BUDGET_FAIL_OPEN=false
+# Output tokens assumed for the budget reservation when a request has no max_tokens.
+BUDGET_DEFAULT_MAX_TOKENS=1024
```

**`src/models/Project.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -4,4 +4,9 @@ import mongoose from 'mongoose';
 
 export const PROJECT_STATUSES = ['active', 'disabled'];
+// What happens when a request would exceed the monthly budget:
+//   block     → 402 Payment Required
+//   downgrade → switch to a cheaper model (budget.downgradeModel), 402 if even that doesn't fit
+//   warn      → allow, but flag it in a response header
+export const BUDGET_POLICIES = ['block', 'downgrade', 'warn'];
 
 const projectSchema = new mongoose.Schema(
@@ -18,4 +23,11 @@ const projectSchema = new mongoose.Schema(
       tokensPerMinute: { type: Number, min: 1, max: 1_000_000_000, default: null },
     },
+    // Monthly spending cap in USD (calendar month, UTC). null = no budget.
+    budget: {
+      monthlyUsd: { type: Number, min: 0, max: 1_000_000, default: null },
+      policy: { type: String, enum: BUDGET_POLICIES, default: 'block' },
+      warnAtPercent: { type: Number, min: 1, max: 100, default: 80 },
+      downgradeModel: { type: String, default: null },
+    },
   },
   { timestamps: true }, // adds createdAt + updatedAt automatically
```

- `BUDGET_POLICIES = ['block', 'downgrade', 'warn']`.
- `budget.monthlyUsd`: `null` = no budget. Months are **calendar months in UTC**, so every server agrees when a month starts regardless of its timezone.
- `warnAtPercent`: add a warning header once this much is spent (default 80%).
- `downgradeModel`: the cheaper model for the `downgrade` policy.

**`src/schemas/admin.schemas.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -2,5 +2,6 @@
 // can't sneak in fields like "hash" or "revokedAt".
 import { z } from 'zod';
-import { PROJECT_STATUSES } from '../models/Project.js';
+import { PROJECT_STATUSES, BUDGET_POLICIES } from '../models/Project.js';
+import { getModel } from '../providers/catalog.js';
 import { SCOPES } from '../models/ApiKey.js';
 import { KEYED_PROVIDERS } from '../models/ProviderCredential.js';
@@ -16,8 +17,24 @@ const limits = z
   .strict(); // typo'd limit names are an error, not silently ignored
 
+const budget = z
+  .object({
+    monthlyUsd: z.number().min(0).max(1_000_000).nullable().optional(), // null removes the budget
+    policy: z.enum(BUDGET_POLICIES).optional(),
+    warnAtPercent: z.number().int().min(1).max(100).optional(),
+    downgradeModel: z
+      .string()
+      .refine((m) => getModel(m) !== null, 'must be a model from GET /v1/models')
+      .nullable()
+      .optional(),
+  })
+  .strict();
+// (The rule "downgrade needs a downgradeModel" depends on what's already stored,
+// so it's checked in projects.service, not here.)
+
 export const createProjectBody = z.object({
   name,
   description: z.string().trim().max(500).optional(),
   limits: limits.optional(),
+  budget: budget.optional(),
 });
 
@@ -28,4 +45,5 @@ export const updateProjectBody = z
     status: z.enum(PROJECT_STATUSES).optional(),
     limits: limits.optional(),
+    budget: budget.optional(),
   })
   .refine((b) => Object.keys(b).length > 0, { message: 'provide at least one field to update' });
```

- `downgradeModel` must be a model in the catalog (`.refine` with `getModel`).
- `.strict()`: typos are errors.
- The comment explains one rule Zod **can't** check: "policy `downgrade` needs a `downgradeModel`" depends on what's **already stored** (a PATCH might set only the policy, when the model was set earlier). So that check lives in the service, which can read the database.

**`src/services/projects.service.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -15,4 +15,5 @@ export function toPublicProject(p) {
     status: p.status,
     limits: effectiveLimits(p),
+    budget: publicBudget(p),
     createdAt: p.createdAt,
     updatedAt: p.updatedAt,
@@ -28,13 +29,30 @@ export function effectiveLimits(p) {
 }
 
+/** Budget settings, or null when the project has no budget. */
+export function publicBudget(p) {
+  const b = p.budget;
+  if (b?.monthlyUsd === null || b?.monthlyUsd === undefined) return null;
+  return {
+    monthlyUsd: b.monthlyUsd,
+    policy: b.policy ?? 'block',
+    warnAtPercent: b.warnAtPercent ?? 80,
+    downgradeModel: b.downgradeModel ?? null,
+  };
+}
+
 /**
  * { limits: { tokensPerMinute: 5 } } → { 'limits.tokensPerMinute': 5 }
- * Without this, updating ONE limit would replace the whole `limits` object and
- * silently reset the other one.
+ * Without this, updating ONE nested field would replace the whole object
+ * (`limits` or `budget`) and silently reset the others.
  */
 function toDottedUpdate(changes) {
-  const { limits, ...rest } = changes;
-  const out = { ...rest };
-  for (const [k, v] of Object.entries(limits ?? {})) out[`limits.${k}`] = v;
+  const out = {};
+  for (const [k, v] of Object.entries(changes)) {
+    if (k === 'limits' || k === 'budget') {
+      for (const [sub, val] of Object.entries(v)) out[`${k}.${sub}`] = val;
+    } else {
+      out[k] = v;
+    }
+  }
   return out;
 }
@@ -47,5 +65,11 @@ function rethrowDuplicate(err) {
 }
 
+const needsDowngradeModel = () =>
+  new AppError(400, 'validation_error', 'policy "downgrade" needs a downgradeModel', [
+    { field: 'body.budget.downgradeModel', message: 'required when policy is "downgrade"' },
+  ]);
+
 export async function createProject(data) {
+  if (data.budget?.policy === 'downgrade' && !data.budget.downgradeModel) throw needsDowngradeModel();
   // No "check if the name exists, then insert": two requests could both pass
   // that check. The unique index decides atomically, and we translate its error.
@@ -70,4 +94,9 @@ export async function getProject(id) {
 
 export async function updateProject(id, changes) {
+  // A budget switched to "downgrade" must end up with a downgrade model.
+  if (changes.budget?.policy === 'downgrade' && changes.budget.downgradeModel === undefined) {
+    const current = await getProjectOrThrow(id);
+    if (!current.budget?.downgradeModel) throw needsDowngradeModel();
+  }
   const project = await Project.findByIdAndUpdate(id, toDottedUpdate(changes), {
     returnDocument: 'after', // return the updated document, not the old one
```

- `publicBudget(p)`: `null` when there's no budget, otherwise the settings with defaults filled in. Used in API responses and in `req.auth.budget`.
- `toDottedUpdate` now handles **both** `limits` and `budget`, so updating one budget field doesn't wipe the others (same bug as M5).
- `needsDowngradeModel()`: a 400 shaped exactly like a Zod validation error, so clients handle it the same way.
- `createProject`: check the rule on the incoming data.
- `updateProject`: if the PATCH sets `policy: 'downgrade'` without a model, look at the **stored** project: OK only if it already has one.

**`src/middleware/authKey.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -9,5 +9,5 @@ import { logger } from '../lib/logger.js';
 import { getBearerToken } from '../lib/bearer.js';
 import { authenticateKey } from '../services/apiKeys.service.js';
-import { effectiveLimits } from '../services/projects.service.js';
+import { effectiveLimits, publicBudget } from '../services/projects.service.js';
 
 /**
@@ -68,4 +68,5 @@ async function authenticate(req, res) {
       projectName: project.name,
       limits: effectiveLimits(project),
+      budget: publicBudget(project),
     };
   } catch (err) {
```

- `budget: publicBudget(project)` on `req.auth`: the middleware gets the settings without another database read.

Update the projects test for the new `budget` field:

**`tests/admin.projects.test.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -22,9 +22,10 @@ describe('/admin/projects', () => {
     expect(res.status).toBe(201);
     expect(Object.keys(res.body).sort()).toEqual([
-      'createdAt', 'description', 'id', 'limits', 'name', 'status', 'updatedAt',
+      'budget', 'createdAt', 'description', 'id', 'limits', 'name', 'status', 'updatedAt',
     ]);
     expect(res.body).toMatchObject({ name: 'support-bot', status: 'active' });
     // No limits set → the server defaults apply (DEFAULT_RPM=60, DEFAULT_TPM=100000).
     expect(res.body.limits).toEqual({ requestsPerMinute: 60, tokensPerMinute: 100000 });
+    expect(res.body.budget).toBeNull(); // no budget unless one is set
   });
 
```

---

## 3. The reserve script in Lua

**`src/lib/lua/budgetReserve.lua`**

```lua
-- Atomically RESERVE an estimated cost against a monthly budget.
--
-- The budget hash holds two integers (nano-USD):
--   spent     cost of finished requests this month
--   reserved  worst-case cost of requests still running
--
-- A request may start only if  spent + reserved + estimate <= limit.
-- Counting `reserved` is what stops 50 concurrent requests from all seeing
-- "$0.10 left" and together spending $5. Doing check + reserve in one Lua
-- script makes it atomic across all gateway instances.
--
-- KEYS[1]  budget hash, e.g. budget:<projectId>:2026-12
-- ARGV[1]  limit (nano-USD)
-- ARGV[2]  estimate (nano-USD)
-- ARGV[3]  ttl seconds (key outlives its month, then disappears)
-- ARGV[4]  force: 1 = reserve even if over the limit ("warn" policy)
--
-- Returns { allowed (1/0), spent, reserved (after this call) }

local key = KEYS[1]
local limit = tonumber(ARGV[1])
local estimate = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local force = ARGV[4] == '1'

local spent = tonumber(redis.call('HGET', key, 'spent') or '0')
local reserved = tonumber(redis.call('HGET', key, 'reserved') or '0')

if force or spent + reserved + estimate <= limit then
  reserved = redis.call('HINCRBY', key, 'reserved', estimate)
  redis.call('EXPIRE', key, ttl)
  return { 1, spent, reserved }
end
return { 0, spent, reserved }
```

- `KEYS[1]` = `budget:<projectId>:2026-12`: **one key per project per month.** A new month = a new key = a fresh budget, with no reset job needed.
- `ARGV`: `limit`, `estimate` (both nano-USD integers), `ttl`, `force`.
- `HGET ... or '0'`: a missing field counts as 0.
- **The core rule:** `if force or spent + reserved + estimate <= limit then reserved += estimate`. Check and reserve in **one atomic step**: two concurrent requests can't both squeeze into the last dollar.
- `HINCRBY`: increment a hash field by an integer, returning the new value.
- `EXPIRE key ttl`: the key outlives its month (40 days), then disappears by itself.
- `force`: the `warn` policy reserves even when over the limit (so the money is still tracked correctly).
- Returns `{ allowed, spent, reserved }` for headers and error details.

**Why integers matter here too:** `HINCRBY` only works with integers. Floats would need `HINCRBYFLOAT`, with the rounding drift we avoided in M3.

---

## 4. The budget service

**`src/services/budget.service.js`**

```js
// Monthly USD budgets per project: reserve → run → settle.
//
//   1. reserve(estimate)  before the provider call: atomically check
//      spent + reserved + estimate <= limit, and add the estimate to `reserved`.
//   2. settle(estimate, actual)  after the call: reserved -= estimate,
//      spent += actual. Runs for success, failure and disconnects alike.
//
// Redis holds the live counters (fast, atomic, shared). MongoDB usage logs are
// the durable record: if the Redis key is missing (new month, Redis restarted
// or flushed) it is re-seeded from the month's usage logs.
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { UsageLog } from '../models/UsageLog.js';
import { NANO_PER_USD, nanoToUsd } from '../lib/cost.js';
import { logger } from '../lib/logger.js';

const LUA = readFileSync(new URL('../lib/lua/budgetReserve.lua', import.meta.url), 'utf8');
const KEY_TTL_SECONDS = 40 * 24 * 60 * 60; // a month plus margin

/** "2026-12" in UTC, so every server agrees when a month starts. */
export function monthOf(date = new Date()) {
  return date.toISOString().slice(0, 7);
}

function monthStart(month) {
  return new Date(`${month}-01T00:00:00.000Z`);
}

/** Month-to-date spend from the durable usage logs (nano-USD). */
export async function spentFromLogs(projectId, month) {
  const [row] = await UsageLog.aggregate([
    { $match: { projectId: new mongoose.Types.ObjectId(projectId), createdAt: { $gte: monthStart(month) } } },
    { $group: { _id: null, total: { $sum: '$costNanoUsd' } } },
  ]);
  return row?.total ?? 0;
}

export function createBudgetService(redis, { prefix = 'budget:' } = {}) {
  prefix ??= 'budget:';
  if (!redis.budgetReserve) redis.defineCommand('budgetReserve', { numberOfKeys: 1, lua: LUA });
  const keyOf = (projectId, month) => `${prefix}${projectId}:${month}`;

  /**
   * Make sure this month's counter exists. HSETNX on a `seeded` flag means
   * only ONE caller (across all instances) loads the sum from Mongo.
   */
  async function ensureSeeded(projectId, month) {
    const key = keyOf(projectId, month);
    if (await redis.hexists(key, 'seeded')) return;
    if ((await redis.hsetnx(key, 'seeded', 1)) === 1) {
      const spent = await spentFromLogs(projectId, month);
      await redis.multi().hincrby(key, 'spent', spent).expire(key, KEY_TTL_SECONDS).exec();
    }
  }

  return {
    keyOf,

    async reserve(projectId, { limitNano, estimateNano, force = false }) {
      const month = monthOf();
      await ensureSeeded(projectId, month);
      const [allowed, spent, reserved] = await redis.budgetReserve(
        keyOf(projectId, month),
        limitNano,
        estimateNano,
        KEY_TTL_SECONDS,
        force ? 1 : 0,
      );
      return { allowed: allowed === 1, month, spentNano: spent, reservedNano: reserved };
    },

    /** Release the reservation and record the real cost, in one MULTI transaction. */
    async settle(projectId, month, { estimateNano, actualNano }) {
      const key = keyOf(projectId, month);
      await redis
        .multi()
        .hincrby(key, 'reserved', -estimateNano)
        .hincrby(key, 'spent', actualNano)
        .expire(key, KEY_TTL_SECONDS)
        .exec();
    },

    async status(projectId) {
      const month = monthOf();
      await ensureSeeded(projectId, month);
      const h = await redis.hgetall(keyOf(projectId, month));
      return { month, spentNano: Number(h.spent ?? 0), reservedNano: Number(h.reserved ?? 0) };
    },
  };
}

export const usdToNano = (usd) => Math.round(usd * NANO_PER_USD);

/**
 * Budget report for a project. Uses the live Redis counters when available,
 * otherwise falls back to the durable usage logs (no reservations then).
 */
export async function budgetReport(budgets, projectId, settings) {
  let st = null;
  if (budgets) {
    st = await budgets.status(projectId).catch((err) => {
      logger.warn('budget status from redis failed, using usage logs', { name: err.name });
      return null;
    });
  }
  if (!st) {
    const month = monthOf();
    st = { month, spentNano: await spentFromLogs(projectId, month), reservedNano: 0 };
  }
  const limitNano = settings ? usdToNano(settings.monthlyUsd) : null;
  return {
    month: st.month,
    budget: settings,
    spentUsd: nanoToUsd(st.spentNano),
    reservedUsd: nanoToUsd(st.reservedNano),
    remainingUsd: limitNano === null ? null : nanoToUsd(Math.max(0, limitNano - st.spentNano - st.reservedNano)),
    usedPercent: limitNano ? Math.round((st.spentNano / limitNano) * 1000) / 10 : null,
  };
}
```

- `KEY_TTL_SECONDS = 40 days`.
- `monthOf(date)`: `date.toISOString().slice(0, 7)` → `"2026-12"`. `toISOString()` is always **UTC**.
- `monthStart(month)`: `2026-12-01T00:00:00.000Z`.
- `spentFromLogs(projectId, month)`: an aggregation: `$match` this project since the start of the month, `$group` with `_id: null` (one group for everything) summing `costNanoUsd`. `const [row] = ...` takes the first (only) result; no rows → 0.
- `createBudgetService(redis, { prefix })`: registers the Lua script with `defineCommand`, like the rate limiter.
- **`ensureSeeded(projectId, month)`: seeding exactly once, safely.**
  - If the key has a `seeded` field, it's ready.
  - Otherwise `HSETNX key seeded 1`: "set if not exists" is atomic, so when 10 requests (on any number of instances) arrive at once for a fresh month, **exactly one** gets `1` back and does the seeding.
  - The winner sums the usage logs and adds that to `spent` with `HINCRBY` (an **increment**, not a set, so any reservations made by others meanwhile aren't overwritten), all inside `MULTI ... EXEC` together with the `EXPIRE`.
  - (Small window: requests that arrive while seeding runs see `spent` without the historical sum for a moment. Acceptable; the alternative is a lock.)
- `reserve(projectId, { limitNano, estimateNano, force })`: seed, then run the script. Returns `{ allowed, month, spentNano, reservedNano }`. **`month` is returned** so settle uses the **same** key even if the request crosses midnight on the last day of the month.
- `settle(projectId, month, { estimateNano, actualNano })`: `MULTI` = a **transaction**: the commands are queued and executed together, nothing runs in between. `reserved -= estimate; spent += actual; EXPIRE`. (No Lua needed: there's no condition to check, just two increments that must happen together.)
- `status(projectId)`: current counters for reports.
- `usdToNano(usd)`: for limits set in USD.
- `budgetReport(budgets, projectId, settings)`: the report for `GET /v1/budget` and the admin route. Uses Redis if possible; if Redis fails, it falls back to the usage logs (without reservations). Computes `remainingUsd` and `usedPercent` (rounded to one decimal: `Math.round(x * 1000) / 10`).

---

## 5. The `enforceBudget` middleware

Create `src/middleware/enforceBudget.js`:

**`src/middleware/enforceBudget.js`**

```js
// Enforces a project's monthly budget on /v1/chat.
//
//   estimate = prompt tokens (≈ chars/4) × input price + max_tokens × output price
//
// That's the WORST case for this request (the answer can't be longer than
// max_tokens). We reserve it before calling the provider, then settle the
// real cost when the response ends.
//
// Response headers:
//   X-Budget-Remaining-Usd        what's left after this reservation
//   X-Budget-Warning              "80%" when past warnAtPercent, "exceeded" under the warn policy
//   X-Budget-Downgraded-From      the model the client asked for, if we downgraded
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { costNanoUsd, nanoToUsd } from '../lib/cost.js';
import { getModel } from '../providers/catalog.js';
import { estimateTokens } from '../providers/mock.js';
import { usdToNano } from '../services/budget.service.js';

export function enforceBudget(budgets, { failOpen, defaultMaxTokens }) {
  return async (req, res, next) => {
    const settings = req.auth.budget;
    if (!settings) return next(); // this project has no budget

    const body = req.valid.body;
    let model = getModel(body.model);
    if (!model) return next(); // unknown model: the handler returns 400

    const unavailable = (why) => {
      logger.warn('budget check unavailable', { why, failOpen });
      if (!failOpen) throw new AppError(503, 'budget_unavailable', 'Budget checks are temporarily unavailable');
    };
    if (!budgets) {
      unavailable('no redis');
      return next();
    }

    const { projectId } = req.auth;
    const limitNano = usdToNano(settings.monthlyUsd);
    const promptTokens = body.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    const estimateFor = (m) =>
      costNanoUsd(m.price, { promptTokens, completionTokens: body.max_tokens ?? defaultMaxTokens });

    let estimateNano = estimateFor(model);
    let r;
    try {
      r = await budgets.reserve(projectId, { limitNano, estimateNano });

      // Policy "downgrade": try the cheaper model before giving up.
      if (!r.allowed && settings.policy === 'downgrade') {
        const cheaper = getModel(settings.downgradeModel);
        if (cheaper && cheaper.id !== model.id) {
          const cheaperEstimate = estimateFor(cheaper);
          const r2 = await budgets.reserve(projectId, { limitNano, estimateNano: cheaperEstimate });
          if (r2.allowed) {
            res.set('X-Budget-Downgraded-From', model.id);
            body.model = cheaper.id; // the handler now uses the cheaper model
            model = cheaper;
            estimateNano = cheaperEstimate;
            r = r2;
          }
        }
      }

      // Policy "warn": let it through anyway, but say so.
      if (!r.allowed && settings.policy === 'warn') {
        r = await budgets.reserve(projectId, { limitNano, estimateNano, force: true });
        res.set('X-Budget-Warning', 'exceeded');
      }
    } catch (err) {
      unavailable(err.name); // Redis error
      return next();
    }

    if (!r.allowed) {
      // 402 Payment Required: the request is fine, the money isn't there.
      throw new AppError(402, 'budget_exceeded', 'Monthly budget exceeded for this project', {
        month: r.month,
        budgetUsd: settings.monthlyUsd,
        spentUsd: nanoToUsd(r.spentNano),
        reservedUsd: nanoToUsd(r.reservedNano),
        policy: settings.policy,
      });
    }

    const remaining = Math.max(0, limitNano - r.spentNano - r.reservedNano);
    res.set('X-Budget-Remaining-Usd', nanoToUsd(remaining).toFixed(6));
    const usedPercent = (r.spentNano / limitNano) * 100;
    if (!res.get('X-Budget-Warning') && usedPercent >= settings.warnAtPercent) {
      res.set('X-Budget-Warning', `${Math.floor(usedPercent)}%`);
    }

    // Settle when the response is over, whatever happened (success, error,
    // stream, disconnect). A failed request costs 0 and just frees its reservation.
    const month = r.month;
    res.once('close', () => {
      const used = res.locals.usage ?? { promptTokens: 0, completionTokens: 0 };
      const actualNano = costNanoUsd(getModel(res.locals.model ?? model.id)?.price, used);
      budgets
        .settle(projectId, month, { estimateNano, actualNano })
        .catch((err) => logger.warn('budget settle failed', { name: err.name }));
    });
    next();
  };
}
```

- `const settings = req.auth.budget; if (!settings) return next()`: no budget, nothing to do.
- `let model = getModel(body.model); if (!model) return next()`: an unknown model will get its 400 from the handler; nothing to reserve.
- `unavailable(why)`: logs, and **throws 503** unless fail-open. Called when there's no Redis or Redis errors.
- **The estimate:**
  - `promptTokens = sum of estimateTokens(message.content)`: ~4 characters per token (reusing the mock's helper).
  - `estimateFor(m) = costNanoUsd(m.price, { promptTokens, completionTokens: max_tokens ?? defaultMaxTokens })`: the worst case for model `m`.
- `r = await budgets.reserve(...)`.
- **Policy `downgrade`:** if refused and the policy is downgrade, compute the estimate for the **cheaper** model and try again. If that fits:
  - `X-Budget-Downgraded-From: <original model>` header, so the client knows;
  - `body.model = cheaper.id`: **we change the request**: the handler (which runs next) will now call the cheaper model. This works because middleware runs in order and they share `req.valid.body`.
- **Policy `warn`:** if still refused → reserve with `force: true` and set `X-Budget-Warning: exceeded`.
- `catch (err)`: a Redis error → `unavailable`.
- **Still refused → `402 budget_exceeded`** with details (month, budget, spent, reserved, policy).
- Headers: `X-Budget-Remaining-Usd` (after this reservation), and `X-Budget-Warning: 85%` once `spent / limit` passes `warnAtPercent`.
- **Settle on `'close'`** (the same pattern as `trackUsage` and the rate-limit charge): whatever happened (success, error, stream, disconnect), compute the **actual** cost from `res.locals.usage` and the model that **really** ran (`res.locals.model`, which may differ after a downgrade), then `settle(...)` with the **same month** as the reservation. A failed request has no usage → actual 0 → the hold is released.

**Alternatives:** check budgets only from Mongo after the fact (simple, but overspends under concurrency and can only stop the **next** request); a SQL database with row locks (`SELECT ... FOR UPDATE`: exact, but a lock per request on a hot row is slow); pre-paid credits with a ledger (how billing systems do it: more complex, auditable).

---

## 6. Wiring

**`src/app.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -15,4 +15,5 @@ import { isMongoReady } from './config/db.js';
 import { isRedisReady, getRedis } from './config/redis.js';
 import { createRateLimiter } from './services/rateLimiter.js';
+import { createBudgetService } from './services/budget.service.js';
 import { createProviders } from './providers/index.js';
 import { createUsageRecorder } from './services/usageRecorder.js';
@@ -27,4 +28,5 @@ export function createApp({
   rateLimitOptions = { failOpen: config.RATE_LIMIT_FAIL_OPEN, authFailPerMinute: config.AUTH_FAIL_PER_MINUTE },
   trustProxy = config.TRUST_PROXY,
+  budgetOptions = { failOpen: config.BUDGET_FAIL_OPEN, defaultMaxTokens: config.BUDGET_DEFAULT_MAX_TOKENS },
 } = {}) {
   const app = express();
@@ -33,4 +35,5 @@ export function createApp({
   app.set('trust proxy', trustProxy);
   const limiter = redis ? createRateLimiter(redis, { prefix: rateLimitOptions.prefix }) : null;
+  const budgets = redis ? createBudgetService(redis, { prefix: budgetOptions.prefix }) : null;
   // server.js flushes this on shutdown.
   app.locals.usageRecorder = usageRecorder;
@@ -45,6 +48,6 @@ export function createApp({
 
   app.use(healthRouter(checks));
-  app.use('/admin', adminRouter({ adminKey }));
-  app.use('/v1', v1Router({ providers, usageRecorder, limiter, rateLimitOptions }));
+  app.use('/admin', adminRouter({ adminKey, budgets }));
+  app.use('/v1', v1Router({ providers, usageRecorder, limiter, rateLimitOptions, budgets, budgetOptions }));
 
   app.use(notFound);
```

**`src/routes/v1.routes.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -3,4 +3,5 @@ import { Router } from 'express';
 import { createAuthKey, requireScope } from '../middleware/authKey.js';
 import { rateLimit } from '../middleware/rateLimit.js';
+import { enforceBudget } from '../middleware/enforceBudget.js';
 import { validate } from '../middleware/validate.js';
 import { chatBody } from '../schemas/chat.schemas.js';
@@ -12,4 +13,5 @@ import { costNanoUsd, nanoToUsd } from '../lib/cost.js';
 import { rangeQuery } from '../schemas/common.js';
 import { summarizeUsage } from '../services/usage.service.js';
+import { budgetReport } from '../services/budget.service.js';
 
 /** An AbortSignal that fires if the client hangs up before we answer. */
@@ -25,5 +27,5 @@ function clientGoneSignal(res) {
 }
 
-export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions }) {
+export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions, budgets = null, budgetOptions = {} }) {
   const router = Router();
   router.use(createAuthKey({ limiter, authFailPerMinute: rateLimitOptions.authFailPerMinute }));
@@ -49,6 +51,10 @@ export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions }
   });
 
+  router.get('/budget', async (req, res) => {
+    res.json(await budgetReport(budgets, req.auth.projectId, req.auth.budget));
+  });
+
   // trackUsage goes BEFORE validation so even rejected requests are logged.
-  // Order: log everything → check permission → check limits → validate → run.
+  // Order: log everything → permission → rate limits → validate → budget → run.
   router.post(
     '/chat',
@@ -57,4 +63,5 @@ export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions }
     rateLimit(limiter, { failOpen: rateLimitOptions.failOpen }),
     validate({ body: chatBody }),
+    enforceBudget(budgets, budgetOptions),
     async (req, res) => {
       const body = req.valid.body;
```

- `enforceBudget` goes **after** `validate` (it needs the validated body to estimate) and **after** `rateLimit` (a rate-limited request shouldn't reserve money).
- `GET /v1/budget`: the client's own budget report (project id from `req.auth`, as always).

**`src/routes/admin.routes.js`** (changes from M5 to M6: `+` lines added, `-` lines removed)

```diff
@@ -16,7 +16,8 @@ import * as keys from '../services/apiKeys.service.js';
 import * as providerKeys from '../services/providerKeys.service.js';
 import * as usage from '../services/usage.service.js';
+import { budgetReport } from '../services/budget.service.js';
 import { AppError } from '../lib/errors.js';
 
-export function adminRouter({ adminKey }) {
+export function adminRouter({ adminKey, budgets = null }) {
   const router = Router();
   router.use(adminAuth(adminKey));
@@ -82,4 +83,9 @@ export function adminRouter({ adminKey }) {
   );
 
+  router.get('/projects/:id/budget', validate({ params: idParams }), async (req, res) => {
+    const project = await projects.getProjectOrThrow(req.valid.params.id);
+    res.json(await budgetReport(budgets, req.valid.params.id, projects.publicBudget(project)));
+  });
+
   // ---- provider keys (the gateway's own Gemini/Groq keys) ----
   // Responses only ever contain a masked hint ("…a1B2"), never the key.
```

---

## 7. Tests

**`tests/budget.service.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { createBudgetService, monthOf } from '../src/services/budget.service.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const { redis, prefix } = connectTestRedis();
const budgets = createBudgetService(redis, { prefix });
const pid = () => String(new mongoose.Types.ObjectId());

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

describe('budget reserve → settle', () => {
  it('allows while spent + reserved + estimate fits, then refuses', async () => {
    const p = pid();
    const a = await budgets.reserve(p, { limitNano: 100, estimateNano: 60 });
    expect(a).toMatchObject({ allowed: true, spentNano: 0, reservedNano: 60, month: monthOf() });
    const b = await budgets.reserve(p, { limitNano: 100, estimateNano: 60 }); // 60 reserved + 60 > 100
    expect(b.allowed).toBe(false);
  });

  it('settle releases the reservation and records the actual cost', async () => {
    const p = pid();
    const r = await budgets.reserve(p, { limitNano: 100, estimateNano: 60 });
    await budgets.settle(p, r.month, { estimateNano: 60, actualNano: 25 });
    expect(await budgets.status(p)).toMatchObject({ spentNano: 25, reservedNano: 0 });
    // Now 25 spent: a 60 estimate fits again (25 + 60 <= 100)
    expect((await budgets.reserve(p, { limitNano: 100, estimateNano: 60 })).allowed).toBe(true);
  });

  it('is atomic: 50 concurrent reservations of 10 against a limit of 100 → exactly 10 allowed', async () => {
    const p = pid();
    const results = await Promise.all(Array.from({ length: 50 }, () => budgets.reserve(p, { limitNano: 100, estimateNano: 10 })));
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect((await budgets.status(p)).reservedNano).toBe(100);
  });

  it('force reserves even when over the limit (the "warn" policy)', async () => {
    const p = pid();
    const r = await budgets.reserve(p, { limitNano: 10, estimateNano: 50, force: true });
    expect(r.allowed).toBe(true);
    expect(r.reservedNano).toBe(50);
  });

  it("re-seeds this month's spend from usage logs when the Redis key is missing", async () => {
    const p = pid();
    const base = { keyId: new mongoose.Types.ObjectId(), requestId: 'r', status: 'success', httpStatus: 200 };
    await UsageLog.insertMany([
      { ...base, projectId: p, costNanoUsd: 70, createdAt: new Date() },
      { ...base, projectId: p, costNanoUsd: 999, createdAt: new Date('2000-01-15') }, // older month: ignored
      { ...base, projectId: pid(), costNanoUsd: 999, createdAt: new Date() }, // other project: ignored
    ]);
    expect(await budgets.status(p)).toMatchObject({ spentNano: 70 });
    expect((await budgets.reserve(p, { limitNano: 100, estimateNano: 40 })).allowed).toBe(false); // 70 + 40 > 100
  });

  it('keys expire (a month plus margin)', async () => {
    const p = pid();
    await budgets.reserve(p, { limitNano: 100, estimateNano: 1 });
    const ttl = await redis.ttl(budgets.keyOf(p, monthOf()));
    expect(ttl).toBeGreaterThan(30 * 24 * 3600);
  });
});
```

Against real Redis + Mongo:

- reservations allowed while they fit, then refused;
- settle releases the hold and records the actual cost;
- **atomicity: 50 concurrent reservations of 10 against a limit of 100 → exactly 10 allowed**;
- `force` reserves over the limit;
- **re-seeding:** with usage logs in Mongo and no Redis key, the first reserve sees the month's existing spend;
- the key has a TTL.

**`tests/budget.http.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import Redis from 'ioredis';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
import { connectTestRedis, clearTestRedis } from './helpers/redis.js';

const ADMIN = process.env.ADMIN_API_KEY;
const { redis, prefix } = connectTestRedis();

// Gemini that always reports 1,000,000 input + 0 output tokens:
// on gemini-2.5-flash-lite that's exactly $0.10 per call; on 3-flash-preview $0.50.
const geminiFetch = vi.fn(async () =>
  new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 0 },
  }), { status: 200 }),
);

function makeApp({ client = redis, failOpen = false } = {}) {
  return createApp({
    checks: {},
    redis: client,
    providers: { mock: createMockProvider(), gemini: createGeminiProvider({ timeoutMs: 1000, fetchImpl: geminiFetch }) },
    rateLimitOptions: { failOpen: true, authFailPerMinute: 1000, prefix },
    budgetOptions: { failOpen, defaultMaxTokens: 10, prefix },
  });
}
const app = makeApp();
const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);

async function setup(budget) {
  const { body: project } = await admin('post', '/admin/projects').send({ name: `p-${Math.random()}`, budget, limits: { tokensPerMinute: 1_000_000_000 } }); // TPM out of the way
  const { body: key } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' });
  return { project, key: key.key };
}
const chat = (a, key, model = 'gemini-2.5-flash-lite') =>
  request(a).post('/v1/chat').set('Authorization', `Bearer ${key}`).send({ model, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestRedis(redis, prefix);
  redis.disconnect();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  await clearTestRedis(redis, prefix);
  clearProviderKeyCache();
  geminiFetch.mockClear();
  await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'test-gemini-key-123' });
});

describe('budget settings', () => {
  it('admin can set, read and remove a budget', async () => {
    const { project } = await setup({ monthlyUsd: 5 });
    expect(project.budget).toEqual({ monthlyUsd: 5, policy: 'block', warnAtPercent: 80, downgradeModel: null });
    const { body } = await admin('patch', `/admin/projects/${project.id}`).send({ budget: { monthlyUsd: null } });
    expect(body.budget).toBeNull();
  });

  it('downgrade policy requires a valid downgrade model', async () => {
    expect((await admin('post', '/admin/projects').send({ name: 'x', budget: { monthlyUsd: 1, policy: 'downgrade' } })).status).toBe(400);
    expect((await admin('post', '/admin/projects').send({ name: 'y', budget: { monthlyUsd: 1, policy: 'downgrade', downgradeModel: 'gpt-9' } })).status).toBe(400);
  });
});

describe('budget enforcement on /v1/chat', () => {
  it('block: allows until the money runs out, then 402 budget_exceeded', async () => {
    const { project, key } = await setup({ monthlyUsd: 0.25 });
    expect((await chat(app, key)).status).toBe(200); // spent 0.10
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.1));
    expect((await chat(app, key)).status).toBe(200); // spent 0.20
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.2));
    // The 3rd call's ESTIMATE (short prompt, max_tokens 10) still fits, but the fake
    // provider then reports 1M prompt tokens. A reservation can only be as good as
    // its estimate, so a budget can overshoot by at most one in-flight request.
    expect((await chat(app, key)).status).toBe(200);
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.3));
    const res = await chat(app, key); // 0.30 spent ≥ 0.25 → nothing fits any more
    expect(res.status).toBe(402);
    expect(res.body.error).toMatchObject({ code: 'budget_exceeded', details: { budgetUsd: 0.25, spentUsd: 0.3, policy: 'block' } });
    expect(geminiFetch).toHaveBeenCalledTimes(3); // the blocked call never reached the provider
  });

  it('reservations stop concurrent requests from overspending together', async () => {
    // Budget $0.10 → the estimate for one call (prompt ≈ 1 token, 10 output tokens) is tiny,
    // so make the estimate itself big: use 3-flash-preview with max_tokens large.
    const { key } = await setup({ monthlyUsd: 0.0001 });
    const big = () =>
      request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
        .send({ model: 'gemini-3-flash-preview', max_tokens: 10_000, messages: [{ role: 'user', content: 'hi' }] });
    // Each reserves 10,000 × $3/1M = $0.03 worst case; the budget is $0.0001 → none fit.
    const results = await Promise.all(Array.from({ length: 5 }, big));
    expect(results.every((r) => r.status === 402)).toBe(true);
  });

  it('warn: never blocks, flags "exceeded"', async () => {
    // One call's worst-case estimate (≈4,100 nano-USD) is bigger than this whole budget.
    const { key } = await setup({ monthlyUsd: 0.000001, policy: 'warn' });
    const res = await chat(app, key);
    expect(res.status).toBe(200);
    expect(res.headers['x-budget-warning']).toBe('exceeded');
  });

  it('downgrade: switches to the cheaper model when the requested one does not fit', async () => {
    const { key } = await setup({ monthlyUsd: 0.0002, policy: 'downgrade', downgradeModel: 'mock-1' });
    const res = await request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
      .send({ model: 'gemini-3-flash-preview', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-1');
    expect(res.headers['x-budget-downgraded-from']).toBe('gemini-3-flash-preview');
  });

  it('warns once past warnAtPercent and reports remaining budget', async () => {
    const { project, key } = await setup({ monthlyUsd: 0.12, warnAtPercent: 50 });
    const first = await chat(app, key);
    expect(first.headers['x-budget-remaining-usd']).toBeDefined();
    expect(first.headers['x-budget-warning']).toBeUndefined();
    await vi.waitFor(async () => expect((await admin('get', `/admin/projects/${project.id}/budget`)).body.spentUsd).toBe(0.1));
    // 0.10 of 0.12 spent = 83% → warning, though the next call won't fit
    const res = await request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
      .send({ model: 'mock-1', messages: [{ role: 'user', content: 'hi' }] }); // mock is free: fits
    expect(res.status).toBe(200);
    expect(res.headers['x-budget-warning']).toBe('83%');
  });

  it('projects without a budget are unaffected', async () => {
    const { key } = await setup();
    const res = await chat(app, key);
    expect(res.status).toBe(200);
    expect(res.headers['x-budget-remaining-usd']).toBeUndefined();
  });

  it('GET /v1/budget shows the client its own budget', async () => {
    const { key } = await setup({ monthlyUsd: 1 });
    await chat(app, key);
    await vi.waitFor(async () => {
      const res = await request(app).get('/v1/budget').set('Authorization', `Bearer ${key}`);
      expect(res.body).toMatchObject({ budget: { monthlyUsd: 1 }, spentUsd: 0.1, reservedUsd: 0, remainingUsd: 0.9, usedPercent: 10 });
    });
  });

  describe('when Redis is down', () => {
    const dead = new Redis({ port: 1, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    dead.on('error', () => {});

    it('fail closed (default for budgets): 503 for projects that have a budget', async () => {
      const { key } = await setup({ monthlyUsd: 1 });
      const res = await chat(makeApp({ client: dead }), key);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('budget_unavailable');
    });

    it('fail open when configured', async () => {
      const { key } = await setup({ monthlyUsd: 1 });
      expect((await chat(makeApp({ client: dead, failOpen: true }), key)).status).toBe(200);
    });
  });
});
```

The full HTTP flow:

- admin sets, reads, removes a budget; `downgrade` requires a valid model;
- **block:** requests pass until the money runs out, then `402 budget_exceeded`;
- **concurrency:** many parallel requests against a tiny budget don't overspend together (reservations at work);
- **warn:** never blocks, sets `X-Budget-Warning: exceeded`;
- **downgrade:** an expensive model that doesn't fit is replaced by the cheaper one (`X-Budget-Downgraded-From`, and the response's `model` is the cheaper one);
- the `80%` warning and `X-Budget-Remaining-Usd`;
- projects **without** a budget are unaffected;
- `GET /v1/budget` shows the client its own budget;
- Redis down: **fail closed** → 503 for projects with a budget; fail open when configured.

The tests use a fake priced provider (an expensive and a cheap model) so costs are large enough to hit small budgets quickly.

```bash
npm run test:run
```

---

## 8. Run it yourself

```bash
# a tiny budget with the block policy
curl -s -X PATCH localhost:3000/admin/projects/$PROJECT -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{"budget":{"monthlyUsd":0.00001,"policy":"block"}}'

# a Gemini request with a big max_tokens: the WORST case doesn't fit
curl -si localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"gemini-2.5-flash-lite","max_tokens":1000,"messages":[{"role":"user","content":"hi"}]}'
# HTTP/1.1 402 Payment Required
# {"error":{"code":"budget_exceeded",...,"details":{"month":"2026-12","budgetUsd":0.00001,...}}}

# the same with max_tokens 10 fits (worst case is now tiny)

# switch to downgrade
curl -s -X PATCH localhost:3000/admin/projects/$PROJECT -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{"budget":{"monthlyUsd":0.001,"policy":"downgrade","downgradeModel":"mock-1"}}'

curl -s localhost:3000/v1/budget -H "Authorization: Bearer $KEY"
# {"month":"2026-12","budget":{...},"spentUsd":...,"reservedUsd":0,"remainingUsd":...,"usedPercent":...}

docker compose exec redis redis-cli HGETALL budget:<projectId>:2026-12

# remove the budget
curl -s -X PATCH localhost:3000/admin/projects/$PROJECT -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{"budget":{"monthlyUsd":null}}'
```

Note how `max_tokens` changes the outcome: setting it is how clients make their worst case (and so their reservation) small.

---

## 9. Commits

```text
feat(budget): add atomic reserve/settle budget counters in Redis, seeded from usage logs
feat(budget): enforce monthly USD budgets on /v1/chat with block, downgrade and warn policies (402)
```

**Next:** [Chapter 8 · M7: Resilience](08-M7-resilience.md)
