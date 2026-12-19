# Chapter 9 · M8: The Dashboard

> **Goal:** see what the gateway is doing. Two analytics endpoints compute everything **inside MongoDB**: totals, error rate, **p50/p95/p99 latency**, cost, failover count, and breakdowns by provider, model, project and error code, plus a **time series** for charts. A small **React + Vite** app (no chart library: hand-made SVG) shows it at `/dashboard`, served by the gateway itself.
>
> **Code at the end of this chapter = commit `85c7424`.** Concepts and videos: [`docs/milestones/M8-dashboard.md`](../milestones/M8-dashboard.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Recording fallbacks](#2-recording-which-model-a-fallback-replaced) · [3. Analytics API](#3-the-analytics-api) · [4. The React app](#4-the-react-dashboard) · [5. Serving it](#5-serving-the-dashboard-from-the-gateway) · [6. Tests](#6-tests) · [7. Run it](#7-run-it-yourself) · [8. Commits](#8-commits)

---

## 1. What we are building and why

```mermaid
flowchart LR
  B[Browser /dashboard] -->|static files| GW[Gateway express.static<br/>dashboard/dist]
  B -->|fetch /admin/dashboard/overview<br/>Authorization: Bearer admin token| A[admin.routes]
  B -->|fetch /admin/dashboard/timeseries| A
  B -->|fetch /admin/providers/health| A
  A --> D[dashboard.service<br/>one aggregation each]
  D --> M[(MongoDB usagelogs)]
```

### Why percentiles, not averages?

Say 99 requests take 200 ms and 1 takes 20 s. The **average** is ~400 ms: it describes **nobody's** experience. Percentiles describe real users:

- **p50** (median): half of requests were faster than this. "Typical."
- **p95**: 95% were faster; the slowest 1 in 20 was slower. "Most users' worst case."
- **p99**: the slowest 1 in 100. "Tail latency": at scale, these are thousands of unhappy users per day.

SLAs and alerts are written in percentiles ("p95 < 500 ms") for this reason.

### Why compute in the database?

A month of logs can be millions of rows. Shipping them to Node to compute percentiles would move gigabytes and take seconds. MongoDB 7's `$percentile` operator computes them **next to the data** and returns a few numbers. Same for grouping and summing.

### Why no chart library?

Chart.js or Recharts would add ~100–200 KB of JavaScript and hide the drawing. A line chart is just an SVG `<path>`: ~160 lines we can fully explain, including hover, tooltip and an accessible table view. (A library is a perfectly good choice in a real job; here, understanding was the goal.)

---

## 2. Recording which model a fallback replaced

To count "requests served by fallback", the usage row needs to know when failover happened.

**`src/models/UsageLog.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -10,5 +10,6 @@ const usageLogSchema = new mongoose.Schema(
     keyId: { type: mongoose.Schema.Types.ObjectId, ref: 'ApiKey', required: true },
     requestId: { type: String, required: true },
-    model: { type: String }, // what the client asked for (may be invalid)
+    model: { type: String }, // the model that answered (or what the client asked for, if none did)
+    fallbackFrom: { type: String }, // set when failover served a different model (M7)
     provider: { type: String }, // who actually served it (null if never reached)
     status: { type: String, enum: ['success', 'error'], required: true },
```

**`src/middleware/trackUsage.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -8,4 +8,5 @@
 // Handlers (and the error handler) leave facts in res.locals:
 //   res.locals.model / .provider / .usage / .stream   set by the chat route
+//   res.locals.fallbackFrom                           set when a fallback model answered (M7)
 //   res.locals.errorCode                               set by errorHandler
 import { getModel } from '../providers/catalog.js';
@@ -30,4 +31,5 @@ export function trackUsage(recorder) {
         model: modelId,
         provider: l.provider,
+        fallbackFrom: l.fallbackFrom,
         status: ok ? 'success' : 'error',
         httpStatus: res.statusCode,
```

**`src/routes/v1.routes.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -75,7 +75,8 @@ export function v1Router({ router: providerRouter, usageRecorder, limiter, rateL
         signal,
         requestId: req.id,
-        onResolved: (m) => {
+        onResolved: (m, requested) => {
           res.locals.model = m.id;
           res.locals.provider = m.provider;
+          res.locals.fallbackFrom = m.id !== requested.id ? requested.id : undefined;
         },
       });
```

**`src/routes/chatStream.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -31,7 +31,8 @@ export async function handleChatStream(req, res, { router, body, signal }) {
     signal,
     requestId: req.id,
-    onResolved: (m) => {
+    onResolved: (m, requested) => {
       res.locals.model = m.id;
       res.locals.provider = m.provider;
+      res.locals.fallbackFrom = m.id !== requested.id ? requested.id : undefined;
     },
   });
```

- `onResolved` now also receives the **requested** model; if they differ, `res.locals.fallbackFrom` is set, and `trackUsage` stores it.

A test for it:

**`tests/failover.test.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -8,4 +8,5 @@ import { ProviderError } from '../src/providers/errors.js';
 import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
 import { parseSSE } from '../src/lib/sse.js';
+import { UsageLog } from '../src/models/UsageLog.js';
 import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';
 
@@ -76,4 +77,13 @@ describe('failover', () => {
   });
 
+  it('records the model that answered and the one it replaced in the usage log', async () => {
+    const app = appWith({ mock: fakeProvider('mock', () => 'unavailable'), 'mock-backup': fakeProvider('mock-backup', () => null) });
+    await chat(app);
+    await new Promise((r) => setTimeout(r, 20)); // 'close' fires after the response
+    await app.locals.usageRecorder.flush();
+    const log = await UsageLog.findOne().lean();
+    expect(log).toMatchObject({ model: 'mock-2', provider: 'mock-backup', fallbackFrom: 'mock-1', status: 'success' });
+  });
+
   it('does NOT fail over when the request itself is bad', async () => {
     const primary = fakeProvider('mock', () => 'bad_request');
```

---

## 3. The analytics API

### 3.1 Query schema

**`src/schemas/common.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -27,2 +27,20 @@ export const usageLogsQuery = listQuery.extend({
   status: z.enum(['success', 'error']).optional(),
 });
+
+// ---- dashboard (M8) ----
+
+const DAY = 24 * 60 * 60 * 1000;
+// Largest window per bucket size, so a chart never has more than ~1,500 points.
+export const BUCKET_MAX_RANGE_MS = { minute: DAY, hour: 62 * DAY, day: 366 * DAY };
+
+export const dashboardQuery = z
+  .object({
+    from: z.coerce.date().optional(),
+    to: z.coerce.date().optional(),
+    projectId: objectId.optional(),
+    bucket: z.enum(['minute', 'hour', 'day']).default('hour'),
+  })
+  .refine((q) => !q.from || !q.to || q.from < q.to, { message: '"from" must be before "to"' })
+  .refine((q) => !q.from || !q.to || q.to - q.from <= BUCKET_MAX_RANGE_MS[q.bucket], {
+    message: 'range too long for this bucket size (minute ≤ 1 day, hour ≤ 62 days, day ≤ 366 days)',
+  });
```

- `bucket`: chart resolution: `minute`, `hour` or `day`.
- `BUCKET_MAX_RANGE_MS`: **limits the number of chart points.** Minute buckets over a year would be 525,600 points: a slow query and a frozen browser. So: minutes for at most 1 day (1,440 points), hours for 62 days (~1,500), days for 366.
- `projectId`: optional filter (all projects if missing).

### 3.2 `src/services/dashboard.service.js`

**`src/services/dashboard.service.js`**

```js
// Dashboard analytics over usage logs (M8): gateway-wide or per project.
//
//   overview   → totals, latency percentiles, error rate, breakdowns by
//                provider / model / project / error code, failover count
//   timeseries → the same metrics per minute/hour/day bucket, for charts
//
// Everything is computed INSIDE MongoDB with one aggregation each:
//   $match   → uses the {createdAt} (TTL) or {projectId, createdAt} index
//   $facet   → several independent groupings over the same matched rows, in one query
//   $percentile (MongoDB 7.0+) → p50/p95/p99 latency without sorting in Node
import mongoose from 'mongoose';
import { UsageLog } from '../models/UsageLog.js';
import { nanoToUsd } from '../lib/cost.js';
import { resolveRange } from './usage.service.js';

const P = [0.5, 0.95, 0.99];

function matchStage({ from, to, projectId }) {
  const match = { createdAt: { $gte: from, $lt: to } };
  if (projectId) match.projectId = new mongoose.Types.ObjectId(projectId);
  return { $match: match };
}

// Shared accumulators. Latency percentiles only over SUCCESSFUL requests:
// a fast 400 or a 30 s timeout would distort "how fast are answers".
const sums = {
  requests: { $sum: 1 },
  errors: { $sum: { $cond: [{ $eq: ['$status', 'error'] }, 1, 0] } },
  promptTokens: { $sum: '$promptTokens' },
  completionTokens: { $sum: '$completionTokens' },
  costNanoUsd: { $sum: '$costNanoUsd' },
  fallbacks: { $sum: { $cond: [{ $ifNull: ['$fallbackFrom', false] }, 1, 0] } },
  latency: {
    $percentile: {
      input: { $cond: [{ $eq: ['$status', 'success'] }, '$latencyMs', null] }, // nulls are ignored
      p: P,
      method: 'approximate',
    },
  },
};

const ms = (v) => (v == null ? null : Math.round(v));

function shape(g) {
  const [p50, p95, p99] = g.latency ?? [];
  return {
    requests: g.requests,
    errors: g.errors,
    errorRate: g.requests ? Math.round((g.errors / g.requests) * 10_000) / 10_000 : 0,
    promptTokens: g.promptTokens,
    completionTokens: g.completionTokens,
    totalTokens: g.promptTokens + g.completionTokens,
    costUsd: nanoToUsd(g.costNanoUsd),
    fallbacks: g.fallbacks,
    latencyMs: { p50: ms(p50), p95: ms(p95), p99: ms(p99) },
  };
}

const EMPTY = { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, costNanoUsd: 0, fallbacks: 0, latency: [] };

export async function overview(query = {}) {
  const { from, to } = resolveRange(query);
  const [facets] = await UsageLog.aggregate([
    matchStage({ from, to, projectId: query.projectId }),
    {
      $facet: {
        totals: [{ $group: { _id: null, ...sums } }],
        byProvider: [{ $group: { _id: '$provider', ...sums } }, { $sort: { requests: -1 } }],
        byModel: [{ $group: { _id: '$model', ...sums } }, { $sort: { costNanoUsd: -1, requests: -1 } }, { $limit: 20 }],
        byProject: [
          { $group: { _id: '$projectId', ...sums } },
          { $sort: { costNanoUsd: -1, requests: -1 } },
          { $limit: 10 },
          // Join the project name. $lookup runs on 10 rows, after the limit.
          { $lookup: { from: 'projects', localField: '_id', foreignField: '_id', as: 'project', pipeline: [{ $project: { name: 1 } }] } },
        ],
        errorsByCode: [
          { $match: { status: 'error' } },
          { $group: { _id: { $ifNull: ['$errorCode', 'unknown'] }, count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 20 },
        ],
      },
    },
  ]);

  return {
    from,
    to,
    projectId: query.projectId ?? null,
    totals: shape(facets.totals[0] ?? EMPTY),
    byProvider: facets.byProvider.map((g) => ({ provider: g._id ?? null, ...shape(g) })),
    byModel: facets.byModel.map((g) => ({ model: g._id ?? null, ...shape(g) })),
    byProject: facets.byProject.map((g) => ({ projectId: String(g._id), name: g.project[0]?.name ?? null, ...shape(g) })),
    errorsByCode: facets.errorsByCode.map((g) => ({ code: g._id, count: g.count })),
  };
}

const BUCKET_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/** Start of the UTC bucket containing `date` (same as $dateTrunc with timezone UTC). */
export function truncate(date, bucket) {
  const d = new Date(date);
  if (bucket === 'day') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return new Date(Math.floor(d.getTime() / BUCKET_MS[bucket]) * BUCKET_MS[bucket]);
}

export async function timeseries(query = {}) {
  const { from, to } = resolveRange(query);
  const bucket = query.bucket ?? 'hour';

  const rows = await UsageLog.aggregate([
    matchStage({ from, to, projectId: query.projectId }),
    { $group: { _id: { $dateTrunc: { date: '$createdAt', unit: bucket, timezone: 'UTC' } }, ...sums } },
    { $sort: { _id: 1 } },
  ]);

  // Fill empty buckets with zeros so charts get a continuous time axis.
  const byTime = new Map(rows.map((r) => [r._id.getTime(), r]));
  const points = [];
  for (let t = truncate(from, bucket).getTime(); t < to.getTime(); t += BUCKET_MS[bucket]) {
    points.push({ t: new Date(t), ...shape(byTime.get(t) ?? EMPTY) });
  }
  return { from, to, bucket, projectId: query.projectId ?? null, points };
}
```

- `P = [0.5, 0.95, 0.99]`: the percentiles we want.
- `matchStage({ from, to, projectId })`: the shared first stage. Without `projectId` it uses the `{ createdAt: 1 }` index (the TTL index doubles as a time index!); with it, the `{ projectId, createdAt }` index.
- **`sums`**: the accumulators, defined **once** and reused by every grouping with `...sums`:
  - `requests`, `errors` (the `$cond` trick from M3), tokens, cost;
  - `fallbacks: { $sum: { $cond: [{ $ifNull: ['$fallbackFrom', false] }, 1, 0] } }`: `$ifNull` returns `false` when the field is missing, so the `$cond` counts rows that **have** a `fallbackFrom`;
  - **`latency: { $percentile: { input, p: P, method: 'approximate' } }`**:
    - `input: { $cond: [{ $eq: ['$status', 'success'] }, '$latencyMs', null] }`: only **successful** requests. `$percentile` ignores `null`s. Why exclude errors? A validation error answers in 2 ms; a provider timeout takes 30 s. Mixing them in distorts "how fast do real answers come back".
    - `method: 'approximate'`: MongoDB 7 uses a streaming algorithm (t-digest) that doesn't need to sort everything: fast and very close to exact. (It's the only method MongoDB 7 offers.)
    - Returns an array `[p50, p95, p99]`.
- `shape(g)`: from raw group to response: error rate rounded to 4 decimals, cost converted once, latency rounded.
- `EMPTY`: zeros for empty windows, so the UI never sees `undefined`.

**`overview(query)`**: one query, five answers, thanks to **`$facet`**:

- `$facet` runs **several sub-pipelines over the same matched documents** in one query. Without it, five separate queries would each re-scan the same rows.
  - `totals`: `$group` with `_id: null` = one group for everything.
  - `byProvider`, `byModel` (top 20 by cost).
  - `byProject` (top 10 by cost) + **`$lookup`**: MongoDB's join. It fetches each project's `name` from the `projects` collection. Its `pipeline: [{ $project: { name: 1 } }]` returns only the name. The comment notes the important detail: the `$lookup` runs **after** `$limit`, so only 10 lookups happen, not one per row.
  - `errorsByCode`: only error rows, grouped by `errorCode`.
- `const [facets] = ...`: `$facet` always outputs exactly one document.
- The result maps `_id`s to readable fields; `g.project[0]?.name` (the join result is an array).

**`timeseries(query)`**:

- `$group` by **`$dateTrunc`**: rounds each `createdAt` **down** to the start of its bucket (`10:47:12` → `10:00` for hours). `timezone: 'UTC'` so every server agrees.
- `$sort: { _id: 1 }`: oldest first.
- **Filling gaps:** if no requests happened between 3 and 4 o'clock, MongoDB returns **no** row for that bucket. A chart would then draw a line straight from 2 o'clock to 5 o'clock, hiding the gap. So we walk every bucket from `from` to `to` and insert zeros where nothing came back. `truncate(date, bucket)` computes the same bucket starts in JS (`Date.UTC(...)` for days; flooring the timestamp for minutes/hours) so the keys match.

### 3.3 Routes

**`src/routes/admin.routes.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -4,5 +4,5 @@ import { Router } from 'express';
 import { adminAuth } from '../middleware/adminAuth.js';
 import { validate } from '../middleware/validate.js';
-import { idParams, listQuery, rangeQuery, usageLogsQuery } from '../schemas/common.js';
+import { idParams, listQuery, rangeQuery, usageLogsQuery, dashboardQuery } from '../schemas/common.js';
 import {
   createProjectBody,
@@ -18,4 +18,5 @@ import * as keys from '../services/apiKeys.service.js';
 import * as providerKeys from '../services/providerKeys.service.js';
 import * as usage from '../services/usage.service.js';
+import * as dashboard from '../services/dashboard.service.js';
 import { budgetReport } from '../services/budget.service.js';
 import { AppError } from '../lib/errors.js';
@@ -71,4 +72,14 @@ export function adminRouter({ adminKey, budgets = null, router: providerRouter =
   });
 
+  // ---- dashboard (M8): gateway-wide analytics, optional ?projectId= ----
+
+  router.get('/dashboard/overview', validate({ query: dashboardQuery }), async (req, res) => {
+    res.json(await dashboard.overview(req.valid.query));
+  });
+
+  router.get('/dashboard/timeseries', validate({ query: dashboardQuery }), async (req, res) => {
+    res.json(await dashboard.timeseries(req.valid.query));
+  });
+
   // ---- usage ----
 
```

---

## 4. The React dashboard

A **separate** small app in `dashboard/` with its own `package.json`. Set it up:

```bash
mkdir dashboard && cd dashboard
npm init -y
npm install react react-dom
npm install -D vite @vitejs/plugin-react
mkdir -p src/components
```

(Or `npm create vite@latest dashboard -- --template react`, then replace its files with the ones below.)

**Why Vite?** It's the standard React build tool now (Create React App is deprecated): instant dev server with hot reload, and `vite build` produces small optimised files. **Why plain React, not Next.js?** The dashboard is a few client-side screens behind a token: no SEO, no server rendering, no routing needed. Next.js would add a second server for nothing.

**`dashboard/package.json`**

```json
{
  "name": "llm-gateway-dashboard",
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview"
  },
  "dependencies": {
    "react": "^19.3.1",
    "react-dom": "^19.3.1"
  },
  "devDependencies": {
    "@vitejs/plugin-react": "^6.3.1",
    "vite": "^8.4.4"
  }
}
```

- `"private": true`: prevents accidentally publishing it to npm.
- `dev` (dev server), `build` (production files into `dist/`), `preview` (serve the built files locally).

**`dashboard/vite.config.js`**

```js
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The built dashboard is served by the gateway at /dashboard (same origin, so
// no CORS). In development, Vite serves it and proxies API calls to the gateway.
export default defineConfig({
  base: '/dashboard/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/admin': 'http://localhost:3000' },
  },
});
```

- `base: '/dashboard/'`: the built HTML refers to its files as `/dashboard/assets/...`, because the gateway serves it under `/dashboard`.
- `server.proxy: { '/admin': 'http://localhost:3000' }`: during development, Vite runs on port 5173 and the gateway on 3000. Calls from the page to `/admin/...` go to Vite, which **forwards** them to the gateway. So the page always calls the **same origin**: no CORS setup needed in development or production.

**`dashboard/index.html`**

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>LLM Gateway · Dashboard</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
```

- The single HTML page. `<div id="root">` is where React renders. `<script type="module" src="/src/main.jsx">`: Vite turns this into the built bundle.

**`dashboard/src/main.jsx`**

```jsx
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
```

- `createRoot(...).render(<App />)`: React 18+'s entry point. `<StrictMode>` runs extra checks in development (it renders components twice to catch side-effect bugs; no effect in production).

**`dashboard/src/api.js`**

```js
// Tiny client for the gateway's admin API. The admin token is kept in
// sessionStorage (cleared when the tab closes), never in localStorage or a cookie.
const TOKEN_KEY = 'gateway-admin-token';

export const getToken = () => sessionStorage.getItem(TOKEN_KEY);
export const setToken = (t) => sessionStorage.setItem(TOKEN_KEY, t);
export const clearToken = () => sessionStorage.removeItem(TOKEN_KEY);

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `HTTP ${status}`);
    this.status = status;
  }
}

export async function api(path, params = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''));
  const res = await fetch(`/admin${path}${qs.size ? `?${qs}` : ''}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body);
  return body;
}
```

- **Where to keep the admin token?** `sessionStorage`: survives page reloads but is **cleared when the tab closes**. `localStorage` would keep it forever on the machine. A cookie would be sent automatically with every request (exposing us to CSRF attacks). The token is only ever sent in the `Authorization` header, by our own code.
- `ApiError`: carries the HTTP status so the app can tell "bad token" (401 → back to login) from other failures.
- `api(path, params)`: builds the query string, skipping empty values (`new URLSearchParams(...)`, `qs.size`), calls `/admin<path>` with the token, parses JSON (`.catch(() => null)` in case the body isn't JSON), and throws on non-2xx.

**`dashboard/src/format.js`**

```js
const int = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export const fmtInt = (n) => (n == null ? '–' : int.format(n));
export const fmtCompact = (n) => (n == null ? '–' : compact.format(n));
export const fmtPct = (r) => (r == null ? '–' : `${(r * 100).toFixed(r < 0.1 ? 2 : 1)}%`);
export const fmtMs = (ms) => (ms == null ? '–' : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);
export function fmtUsd(v) {
  if (v == null) return '–';
  if (v === 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(6)}`;
  return `$${v.toFixed(2)}`;
}
export function fmtTime(t, bucket) {
  const d = new Date(t);
  const opts = bucket === 'day' ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  return d.toLocaleString('en-US', opts);
}
```

- `Intl.NumberFormat`: the browser's built-in number formatting: `12,345`, compact `12.3K`. Created once (creating formatters is relatively expensive).
- `fmtPct`: two decimals under 10% (0.25% matters for error rates), one above.
- `fmtMs`: `850 ms` or `1.25 s`.
- `fmtUsd`: six decimals for tiny amounts (`$0.000130`), two otherwise.
- `fmtTime`: date only for day buckets, date + time otherwise.
- `'–'` for missing values (e.g. no latency when there were no successful requests): **never show 0 for "no data"**, that would be a lie.

**`dashboard/src/App.jsx`**

```jsx
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, getToken, setToken, clearToken } from './api.js';
import { LineChart } from './components/LineChart.jsx';
import { Breakdown } from './components/Breakdown.jsx';
import { fmtCompact, fmtInt, fmtMs, fmtPct, fmtUsd } from './format.js';

const HOUR = 3_600_000;
const RANGES = {
  '1h': { label: 'Last hour', ms: HOUR, bucket: 'minute' },
  '24h': { label: 'Last 24 hours', ms: 24 * HOUR, bucket: 'hour' },
  '7d': { label: 'Last 7 days', ms: 7 * 24 * HOUR, bucket: 'hour' },
  '30d': { label: 'Last 30 days', ms: 30 * 24 * HOUR, bucket: 'day' },
};

// Categorical slots 1 and 2 (validated as an adjacent pair, light and dark).
const S1 = 'var(--series-1)';
const S2 = 'var(--series-2)';

function Login({ onDone, error }) {
  const [value, setValue] = useState('');
  return (
    <main className="login">
      <form className="card" onSubmit={(e) => { e.preventDefault(); setToken(value.trim()); onDone(); }}>
        <h1>LLM Gateway</h1>
        <label htmlFor="token">Admin token</label>
        <input id="token" type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} required minLength={32} />
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit">Open dashboard</button>
        <p className="muted small">Kept in this tab only (sessionStorage).</p>
      </form>
    </main>
  );
}

function Tile({ label, value, sub }) {
  return (
    <div className="card tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

const STATE = {
  closed: { icon: '●', label: 'Healthy', cls: 'good' },
  half_open: { icon: '◐', label: 'Testing', cls: 'warning' },
  open: { icon: '✕', label: 'Circuit open', cls: 'critical' },
};

function Health({ rows }) {
  return (
    <section className="card">
      <h3>Providers</h3>
      <ul className="health">
        {rows.map((r) => {
          const s = STATE[r.state] ?? STATE.closed;
          return (
            <li key={r.provider}>
              <span className="provider">{r.provider}</span>
              <span className={`status ${s.cls}`}><span className="status-icon" aria-hidden="true">{s.icon}</span>{s.label}</span>
              {r.retryInMs != null && <span className="muted small">retry in {Math.ceil(r.retryInMs / 1000)} s</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default function App() {
  const [authed, setAuthed] = useState(Boolean(getToken()));
  const [authError, setAuthError] = useState(null);
  const [range, setRange] = useState('24h');
  const [projectId, setProjectId] = useState('');
  const [projects, setProjects] = useState([]);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    const r = RANGES[range];
    const to = new Date();
    const params = { from: new Date(to - r.ms).toISOString(), to: to.toISOString(), bucket: r.bucket, projectId };
    setLoading(true);
    try {
      const [overview, series, health, projectList] = await Promise.all([
        api('/dashboard/overview', params),
        api('/dashboard/timeseries', params),
        api('/providers/health'),
        api('/projects', { limit: 100 }),
      ]);
      setData({ overview, series, health: health.data });
      setProjects(projectList.data);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        clearToken();
        setAuthError('That token was rejected.');
        setAuthed(false);
      } else {
        setError(e.message);
      }
    } finally {
      setLoading(false);
    }
  }, [range, projectId]);

  useEffect(() => {
    if (!authed) return undefined;
    load();
    const t = setInterval(load, 30_000); // auto-refresh
    return () => clearInterval(t);
  }, [authed, load]);

  if (!authed) return <Login error={authError} onDone={() => { setAuthError(null); setAuthed(true); }} />;

  const o = data?.overview;
  const points = data?.series.points ?? [];
  const bucket = data?.series.bucket;

  return (
    <div className="viz-root">
      <header className="top">
        <h1>LLM Gateway</h1>
        <div className="filters" role="group" aria-label="Filters">
          <select aria-label="Time range" value={range} onChange={(e) => setRange(e.target.value)}>
            {Object.entries(RANGES).map(([k, r]) => <option key={k} value={k}>{r.label}</option>)}
          </select>
          <select aria-label="Project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">All projects</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button type="button" onClick={load} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>
          <button type="button" className="secondary" onClick={() => { clearToken(); setAuthed(false); }}>Sign out</button>
        </div>
      </header>

      {error && <p className="error" role="alert">Could not load data: {error}</p>}

      {o && (
        <main>
          <section className="tiles">
            <Tile label="Requests" value={fmtCompact(o.totals.requests)} sub={`${fmtInt(o.totals.totalTokens)} tokens`} />
            <Tile label="Error rate" value={fmtPct(o.totals.errorRate)} sub={`${fmtInt(o.totals.errors)} errors`} />
            <Tile label="Cost" value={fmtUsd(o.totals.costUsd)} />
            <Tile label="Latency p95" value={fmtMs(o.totals.latencyMs.p95)} sub={`p50 ${fmtMs(o.totals.latencyMs.p50)} · p99 ${fmtMs(o.totals.latencyMs.p99)}`} />
            <Tile label="Served by fallback" value={fmtInt(o.totals.fallbacks)} sub="failover requests" />
          </section>

          <section className="charts">
            <LineChart title="Requests and errors" points={points} bucket={bucket} format={fmtCompact}
              series={[
                { key: 'requests', label: 'Requests', color: S1, get: (p) => p.requests },
                { key: 'errors', label: 'Errors', color: S2, get: (p) => p.errors },
              ]} />
            <LineChart title="Latency (successful requests)" points={points} bucket={bucket} format={fmtMs}
              series={[
                { key: 'p50', label: 'p50', color: S1, get: (p) => p.latencyMs.p50 },
                { key: 'p95', label: 'p95', color: S2, get: (p) => p.latencyMs.p95 },
              ]} />
            <LineChart title="Cost (USD)" points={points} bucket={bucket} format={fmtUsd}
              series={[{ key: 'cost', label: 'Cost', color: S1, get: (p) => p.costUsd }]} />
          </section>

          <section className="grid2">
            <Health rows={data.health} />
            <Breakdown title="Errors by code" rows={o.errorsByCode} barKey="count"
              label={{ header: 'Code', get: (r) => r.code }}
              columns={[{ header: 'Count', get: (r) => r.count, format: fmtInt }]} />
            <Breakdown title="By provider" rows={o.byProvider} barKey="requests"
              label={{ header: 'Provider', get: (r) => r.provider ?? 'none (rejected before routing)' }}
              columns={[
                { header: 'Requests', get: (r) => r.requests, format: fmtInt },
                { header: 'Errors', get: (r) => r.errorRate, format: fmtPct },
                { header: 'p95', get: (r) => r.latencyMs.p95, format: fmtMs },
                { header: 'Cost', get: (r) => r.costUsd, format: fmtUsd },
              ]} />
            <Breakdown title="By model" rows={o.byModel} barKey="costUsd"
              label={{ header: 'Model', get: (r) => r.model }}
              columns={[
                { header: 'Requests', get: (r) => r.requests, format: fmtInt },
                { header: 'Tokens', get: (r) => r.totalTokens, format: fmtCompact },
                { header: 'Cost', get: (r) => r.costUsd, format: fmtUsd },
              ]} />
            <Breakdown title="Top projects by cost" rows={o.byProject} barKey="costUsd"
              label={{ header: 'Project', get: (r) => r.name ?? r.projectId }}
              columns={[
                { header: 'Requests', get: (r) => r.requests, format: fmtInt },
                { header: 'Errors', get: (r) => r.errorRate, format: fmtPct },
                { header: 'Cost', get: (r) => r.costUsd, format: fmtUsd },
              ]} />
          </section>
        </main>
      )}
    </div>
  );
}
```

- `RANGES`: each time range picks a **bucket size** that fits within the API's limits (1 hour → minute points, 30 days → day points).
- `S1`, `S2`: colours come from CSS variables (defined in `styles.css`), so light/dark mode works without touching JS.
- **`Login`**: a form with a password-type input (the token isn't shown on screen). On submit: save the token and tell the parent. `minLength={32}` matches the server's rule.
- **`Tile`**: one big number with a label and a sub-line ("KPI tiles").
- **`Health`** and `STATE`: breaker state per provider. **Each state has an icon and a word, not just a colour** (● Healthy, ◐ Testing, ✕ Circuit open), so colour-blind users and screen readers get the same information.
- **`App`**:
  - state: `authed`, filters (`range`, `projectId`), `data`, `error`, `loading`.
  - `load` (wrapped in `useCallback` so its identity only changes when filters change): computes `from`/`to`, fetches **four endpoints in parallel** with `Promise.all`, stores the results. A **401** means the token is bad: clear it and return to login with a message.
  - `useEffect`: when signed in, load now and **every 30 s** (auto-refresh). The cleanup function clears the interval when filters change or the component unmounts; without it, intervals would pile up.
  - Layout: header with filters (one row, above the charts), error message (`role="alert"` so screen readers announce it), five tiles, three charts, then provider health and four breakdown tables.
  - **One measure per chart:** requests+errors (same unit), latency p50+p95 (ms), cost (USD). Never two different units on one chart with two y-axes: that's one of the most misleading chart types.

**`dashboard/src/components/LineChart.jsx`**

```jsx
// A small, dependency-free SVG line chart for time series.
//
// - One y-axis (never two): different measures get separate charts.
// - 2px lines, recessive grid, hover crosshair + tooltip with every series' value.
// - ≥2 series: legend above the plot; identity is never color alone (legend
//   swatch + name, and the tooltip lists names).
// - A "Show table" toggle gives the same numbers as an accessible table.
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fmtTime } from '../format.js';

const H = 200;
const M = { top: 12, right: 16, bottom: 26, left: 56 };

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(600);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/**
 * @param {{ title: string, points: {t: string}[], bucket: string,
 *           series: {key: string, label: string, color: string, get: (p) => number|null}[],
 *           format: (v: number) => string }} props
 */
export function LineChart({ title, points, bucket, series, format }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const [showTable, setShowTable] = useState(false);
  const titleId = useId();

  const iw = width - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const n = points.length;

  const { yMax, x, y } = useMemo(() => {
    const max = Math.max(0, ...points.flatMap((p) => series.map((s) => s.get(p) ?? 0)));
    const yMax = niceMax(max);
    return {
      yMax,
      x: (i) => M.left + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw),
      y: (v) => M.top + ih - (v / yMax) * ih,
    };
  }, [points, series, n, iw, ih]);

  // Lines break at gaps (null = e.g. no successful requests → no latency).
  // A value with no neighbours would be an invisible zero-length path, so it gets a dot.
  const paths = series.map((s) => {
    let d = '';
    const dots = [];
    points.forEach((p, i) => {
      const v = s.get(p);
      if (v == null) return;
      const prev = i > 0 && s.get(points[i - 1]) != null;
      const next = i < n - 1 && s.get(points[i + 1]) != null;
      if (!prev && !next) dots.push([x(i), y(v)]);
      d += `${prev ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    return { d, dots };
  });

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax);
  const xTickEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 110))));

  function onMove(e) {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left - M.left;
    const i = Math.round(n <= 1 ? 0 : (px / iw) * (n - 1));
    setHover(i >= 0 && i < n ? i : null);
  }

  const hp = hover != null ? points[hover] : null;

  return (
    <figure className="card chart" aria-labelledby={titleId}>
      <figcaption className="chart-head">
        <h3 id={titleId}>{title}</h3>
        {series.length > 1 && (
          <ul className="legend">
            {series.map((s) => (
              <li key={s.key}><span className="swatch" style={{ background: s.color }} />{s.label}</li>
            ))}
          </ul>
        )}
      </figcaption>

      <div ref={ref} className="plot">
        <svg width={width} height={H} role="img" aria-label={`${title} over time`}
          onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          {yTicks.map((v) => (
            <g key={v}>
              <line className="grid" x1={M.left} x2={M.left + iw} y1={y(v)} y2={y(v)} />
              <text className="tick" x={M.left - 8} y={y(v)} dy="0.32em" textAnchor="end">{format(v)}</text>
            </g>
          ))}
          {points.map((p, i) => (i % xTickEvery === 0 ? (
            <text key={p.t} className="tick" x={x(i)} y={H - 6} textAnchor="middle">{fmtTime(p.t, bucket)}</text>
          ) : null))}
          {series.map((s, si) => (
            <g key={s.key}>
              <path d={paths[si].d} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              {paths[si].dots.map(([cx, cy]) => <circle key={cx} cx={cx} cy={cy} r="3" fill={s.color} />)}
            </g>
          ))}
          {hp && (
            <g>
              <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + ih} />
              {series.map((s) => {
                const v = s.get(hp);
                return v == null ? null : (
                  <circle key={s.key} cx={x(hover)} cy={y(v)} r="4.5" fill={s.color} stroke="var(--surface-1)" strokeWidth="2" />
                );
              })}
            </g>
          )}
          {/* Transparent hit area covering the whole plot: hover anywhere, not just on the 2px line. */}
          <rect x={M.left} y={M.top} width={iw} height={ih} fill="transparent" />
        </svg>
        {hp && (
          <div className="tooltip" style={{ left: x(hover) > width / 2 ? x(hover) - 184 : x(hover) + 12, top: M.top }}>
            <div className="tooltip-title">{fmtTime(hp.t, bucket)}</div>
            {series.map((s) => (
              <div key={s.key} className="tooltip-row">
                <span className="swatch" style={{ background: s.color }} />
                <span>{s.label}</span>
                <strong>{s.get(hp) == null ? '–' : format(s.get(hp))}</strong>
              </div>
            ))}
          </div>
        )}
      </div>

      <button type="button" className="link" onClick={() => setShowTable((v) => !v)} aria-expanded={showTable}>
        {showTable ? 'Hide table' : 'Show table'}
      </button>
      {showTable && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Time</th>{series.map((s) => <th key={s.key} className="num">{s.label}</th>)}</tr></thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.t}><td>{fmtTime(p.t, bucket)}</td>{series.map((s) => <td key={s.key} className="num">{s.get(p) == null ? '–' : format(s.get(p))}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}
```

- **Scales:** a "scale" maps a data value to a pixel. `x(i)`: point index → horizontal pixel across the inner width. `y(v)`: value → vertical pixel; SVG's y grows **downward**, hence `M.top + ih - (v / yMax) * ih`.
- `M` = margins for the axis labels; `iw`/`ih` = the inner plot size.
- `niceMax(v)`: rounds the top of the axis up to 1, 2, 5 or 10 × a power of ten (e.g. 37 → 50), so tick labels are round numbers.
- `useWidth()`: a custom hook. A **`ResizeObserver`** reports the container's width whenever it changes, so the SVG fills its card and re-draws on window resize. `useLayoutEffect` runs before the browser paints, avoiding a flash at the wrong size.
- `useMemo(...)`: recompute the scales only when the data or size changes.
- **Paths:** an SVG path is a string of commands: `M x,y` = move the pen without drawing, `L x,y` = draw a line to. Each series becomes one path. **Gaps:** `null` values (e.g. no latency in an hour with no successful requests) aren't drawn as 0; the line **breaks** (the next point starts with `M` again). A lone point with no neighbours gets a dot, since a zero-length line is invisible.
- Axis ticks: 5 horizontal grid lines with labels; x labels spaced so they don't overlap (`xTickEvery` based on ~110 px per label).
- **Hover:** `onMove` converts the mouse's x position into the nearest point index; the chart then draws a vertical crosshair, a dot on each line, and an HTML **tooltip** listing every series' value at that time. The tooltip flips to the left side when near the right edge.
- **The transparent `<rect>`** covers the whole plot area, so hovering works anywhere, not only exactly on a 2 px line.
- **Accessibility:** `<figure>` with `aria-labelledby` pointing at the title; the SVG has `role="img"` and an `aria-label`; the legend shows a swatch **and** a name; and a **"Show table"** button reveals the same numbers as a real `<table>`, which screen readers can navigate (`aria-expanded` tells them whether it's open).

**`dashboard/src/components/Breakdown.jsx`**

```jsx
// A breakdown table with an inline bar for the sorted measure (single hue:
// the bars show magnitude, not identity, so one color is right).
export function Breakdown({ title, rows, label, columns, barKey }) {
  const max = Math.max(0, ...rows.map((r) => r[barKey] ?? 0));
  return (
    <section className="card">
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className="muted">No data in this range.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{label.header}</th>
                {columns.map((c) => <th key={c.header} className="num">{c.header}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={label.get(r) ?? i}>
                  <td>
                    <div className="bar-cell">
                      <span>{label.get(r) ?? '—'}</span>
                      <span className="bar" style={{ width: `${max ? ((r[barKey] ?? 0) / max) * 100 : 0}%` }} aria-hidden="true" />
                    </div>
                  </td>
                  {columns.map((c) => <td key={c.header} className="num">{c.format(c.get(r))}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
```

- A table with an inline bar in the first column, proportional to `barKey` (e.g. cost). **One colour** for all bars: the bars show **size**, not **identity**, so they don't need different colours.
- `rows.length === 0` → "No data in this range." (an **empty state**: never an empty, confusing box).
- `columns`: each has `header`, `get` (extract the value) and `format`. The table is generic: `App.jsx` reuses it for errors, providers, models and projects.
- `className="num"` right-aligns numbers (so digits line up).

**`dashboard/src/styles.css`**

```css
/* Colors are roles (CSS custom properties); dark mode uses its own selected
   steps, not an automatic inversion. Series 1/2 = categorical slots 1 and 2. */
:root {
  color-scheme: light;
  --surface-0: #f5f5f4;
  --surface-1: #ffffff;
  --border: #e4e4e2;
  --grid: #ececea;
  --text-primary: #191919;
  --text-secondary: #666666;
  --series-1: #257de0;
  --series-2: #f47230;
  --bar: #a8c9f0;
  /* status palette: fixed, same in both modes; used on icons, text stays in text inks */
  --good: #0aac23;
  --warning: #fbb315;
  --critical: #dc3c3d;
  --accent: #257de0;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --surface-0: #111111;
    --surface-1: #191919;
    --border: #2c2c2c;
    --grid: #262626;
    --text-primary: #efefef;
    --text-secondary: #9c9c9c;
    --series-1: #338ced;
    --series-2: #e76624;
    --bar: #24507f;
    --accent: #338ced;
  }
}

* { box-sizing: border-box; }
body {
  margin: 0;
  font: 14px/1.45 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  background: var(--surface-0);
  color: var(--text-primary);
}
h1 { font-size: 18px; margin: 0; }
h3 { font-size: 14px; margin: 0 0 12px; font-weight: 600; }

.viz-root { max-width: 1280px; margin: 0 auto; padding: 16px 20px 40px; }
.top { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin-bottom: 16px; }
.filters { display: flex; flex-wrap: wrap; gap: 8px; }

select, input, button {
  font: inherit;
  color: var(--text-primary);
  background: var(--surface-1);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 10px;
}
button { cursor: pointer; background: var(--accent); color: #fff; border-color: transparent; }
button.secondary { background: var(--surface-1); color: var(--text-primary); border-color: var(--border); }
button:disabled { opacity: 0.6; cursor: default; }
button.link { background: none; color: var(--text-secondary); border: none; padding: 4px 0; text-decoration: underline; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.card { background: var(--surface-1); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
.muted { color: var(--text-secondary); }
.small { font-size: 12px; }
.error { color: var(--text-primary); border-left: 3px solid var(--critical); padding-left: 8px; }

.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 12px; }
.tile-label { color: var(--text-secondary); font-size: 12px; }
.tile-value { font-size: 26px; font-weight: 600; font-variant-numeric: tabular-nums; margin-top: 2px; }
.tile-sub { color: var(--text-secondary); font-size: 12px; margin-top: 2px; }

.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 12px; margin-bottom: 12px; }
.chart { margin: 0; }
.chart-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.legend { display: flex; gap: 12px; list-style: none; margin: 0; padding: 0; color: var(--text-secondary); font-size: 12px; }
.legend li { display: flex; align-items: center; gap: 6px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; }
.plot { position: relative; width: 100%; }
.plot svg { display: block; }
.grid { stroke: var(--grid); stroke-width: 1; }
.tick { fill: var(--text-secondary); font-size: 11px; font-variant-numeric: tabular-nums; }
.crosshair { stroke: var(--text-secondary); stroke-width: 1; stroke-dasharray: 3 3; }
.tooltip {
  position: absolute;
  pointer-events: none;
  min-width: 160px;
  background: var(--surface-1);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.12);
  font-size: 12px;
}
.tooltip-title { color: var(--text-secondary); margin-bottom: 4px; }
.tooltip-row { display: grid; grid-template-columns: 10px 1fr auto; gap: 6px; align-items: center; }
.tooltip-row strong { font-variant-numeric: tabular-nums; }

.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 12px; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th { text-align: left; color: var(--text-secondary); font-weight: 500; border-bottom: 1px solid var(--border); padding: 6px 8px; }
td { border-bottom: 1px solid var(--grid); padding: 6px 8px; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.bar-cell { display: grid; gap: 4px; }
.bar { display: block; height: 4px; border-radius: 2px; background: var(--bar); min-width: 2px; }

.health { list-style: none; margin: 0; padding: 0; }
.health li { display: flex; gap: 12px; align-items: center; padding: 6px 0; border-bottom: 1px solid var(--grid); }
.provider { min-width: 110px; font-weight: 500; }
.status { font-weight: 500; display: inline-flex; gap: 6px; align-items: center; }
.status-icon { font-size: 13px; }
.status.good .status-icon { color: var(--good); }
.status.warning .status-icon { color: var(--warning); }
.status.critical .status-icon { color: var(--critical); }

.login { min-height: 100vh; display: grid; place-items: center; padding: 20px; }
.login form { width: min(380px, 100%); display: grid; gap: 10px; }
.login label { color: var(--text-secondary); font-size: 12px; }
```

- **CSS custom properties** (`--surface-1`, `--text-primary`, `--series-1`, `--good`, ...) define the theme once. `@media (prefers-color-scheme: dark)` swaps them for dark mode, following the operating system setting.
- The two series colours are a **validated pair**: distinguishable for common types of colour blindness, in both light and dark mode.
- `font-variant-numeric: tabular-nums` makes every digit the same width, so numbers in columns line up and don't jiggle when they update.
- Status colours (`--good`, `--warning`, `--critical`) colour only the health **icons** (`.status.good .status-icon`) and the error message border, never data series. The text next to them stays in the normal text colour.
- A responsive grid: tiles and cards wrap on narrow screens.

---

## 5. Serving the dashboard from the gateway

**`src/app.js`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -5,4 +5,7 @@
 // real port and no real databases. Dependencies like health checks are passed
 // in (dependency injection), so tests can swap in fakes.
+import fs from 'node:fs';
+import path from 'node:path';
+import { fileURLToPath } from 'node:url';
 import express from 'express';
 import { requestId } from './middleware/requestId.js';
@@ -22,4 +25,6 @@ import { createUsageRecorder } from './services/usageRecorder.js';
 import { UsageLog } from './models/UsageLog.js';
 
+const DASHBOARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/dist');
+
 export function createApp({
   checks = { mongo: isMongoReady, redis: isRedisReady },
@@ -62,4 +67,19 @@ export function createApp({
   app.use('/v1', v1Router({ router, usageRecorder, limiter, rateLimitOptions, budgets, budgetOptions }));
 
+  // The React dashboard (M8), if it has been built (npm run build:dashboard).
+  // Static files only: the page asks for the admin token and calls /admin/* itself.
+  if (fs.existsSync(path.join(DASHBOARD_DIR, 'index.html'))) {
+    app.use(
+      '/dashboard',
+      express.static(DASHBOARD_DIR, {
+        index: 'index.html',
+        // Built assets have content hashes in their names, so they can be cached
+        // for a long time; index.html must always be revalidated to pick up new builds.
+        setHeaders: (res, file) =>
+          res.set('Cache-Control', file.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable'),
+      }),
+    );
+  }
+
   app.use(notFound);
   app.use(errorHandler); // must be last
```

- `DASHBOARD_DIR`: `dashboard/dist`, resolved relative to `app.js` itself (`import.meta.url` → a file path with `fileURLToPath`), so it works from any working directory.
- **Only if it's been built** (`fs.existsSync(.../index.html)`): tests and fresh clones without a build still work.
- `express.static(DASHBOARD_DIR, ...)`: serves the files as-is.
- **Caching:** Vite names built assets with a **content hash** (`index-3f2a9c.js`). A new build = new file names. So these files can be cached for a year (`immutable`). But `index.html` keeps its name and must always be checked (`no-cache` = "revalidate before using"), so users get new builds immediately.
- **Same origin:** the dashboard and the API are both on the gateway's domain, so the browser needs no CORS. And the page is static: it has no access to anything without the admin token.

**`package.json`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -9,5 +9,6 @@
     "start": "node src/server.js",
     "test": "vitest",
-    "test:run": "vitest run"
+    "test:run": "vitest run",
+    "build:dashboard": "npm --prefix dashboard ci && npm --prefix dashboard run build"
   },
   "engines": {
```

- `build:dashboard`: `npm --prefix dashboard ci` (install the dashboard's exact locked dependencies) then build it. Run from the project root.

**`.gitignore`** (changes from M7 to M8: `+` lines added, `-` lines removed)

```diff
@@ -13,2 +13,4 @@ Thumbs.db
 
 # build artifacts for the learning guides (sources are kept, temp output is not)
+
+dashboard/dist/
```

- `dashboard/dist/` is a build output: never committed.

---

## 6. Tests

**`tests/dashboard.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { Project } from '../src/models/Project.js';
import { truncate } from '../src/services/dashboard.service.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const app = createApp({ checks: {}, providers: { mock: createMockProvider() } });
const get = (url) => request(app).get(url).set('Authorization', `Bearer ${ADMIN}`);

const T0 = new Date('2026-12-10T10:00:00Z');
const at = (min) => new Date(T0.getTime() + min * 60_000);
const RANGE = `from=${T0.toISOString()}&to=${at(180).toISOString()}`;

let alpha, beta;

function row(project, over = {}) {
  return {
    projectId: project._id,
    keyId: new mongoose.Types.ObjectId(),
    requestId: crypto.randomUUID(),
    model: 'mock-1',
    provider: 'mock',
    status: 'success',
    httpStatus: 200,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    costNanoUsd: 1000,
    latencyMs: 100,
    stream: false,
    createdAt: at(5),
    ...over,
  };
}

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  [alpha, beta] = await Project.create([{ name: 'alpha' }, { name: 'beta' }]);
  const rows = [];
  // alpha: 100 successes in hour 1 with latencies 1..100 ms
  for (let i = 1; i <= 100; i++) rows.push(row(alpha, { latencyMs: i, createdAt: at(i % 60) }));
  // alpha: 2 errors in hour 2 (a slow timeout must NOT affect latency percentiles)
  rows.push(row(alpha, { status: 'error', httpStatus: 504, errorCode: 'provider_timeout', latencyMs: 30_000, costNanoUsd: 0, createdAt: at(70) }));
  rows.push(row(alpha, { status: 'error', httpStatus: 429, errorCode: 'rate_limited', latencyMs: 1, costNanoUsd: 0, createdAt: at(75) }));
  // beta: 3 expensive requests served by a fallback, in hour 3
  for (let i = 0; i < 3; i++) {
    rows.push(row(beta, { model: 'mock-2', provider: 'mock-backup', fallbackFrom: 'mock-1', costNanoUsd: 1_000_000, createdAt: at(130 + i) }));
  }
  // outside the range: ignored
  rows.push(row(beta, { createdAt: at(-5) }));
  await UsageLog.insertMany(rows);
});

describe('GET /admin/dashboard/overview', () => {
  it('computes totals, error rate, latency percentiles (successes only) and fallbacks', async () => {
    const res = await get(`/admin/dashboard/overview?${RANGE}`);
    expect(res.status).toBe(200);
    const { totals } = res.body;
    expect(totals).toMatchObject({ requests: 105, errors: 2, fallbacks: 3, promptTokens: 1050, completionTokens: 525 });
    expect(totals.errorRate).toBeCloseTo(2 / 105, 4);
    expect(totals.costUsd).toBeCloseTo((100 * 1000 + 3 * 1_000_000) / 1e9, 9);
    // successes: 1..100 ms (alpha) + three 100 ms (beta). The 30 s timeout is excluded.
    expect(totals.latencyMs.p50).toBeGreaterThanOrEqual(49);
    expect(totals.latencyMs.p50).toBeLessThanOrEqual(53);
    expect(totals.latencyMs.p99).toBeLessThanOrEqual(100);
  });

  it('breaks down by provider, model, project (with names) and error code', async () => {
    const { body } = await get(`/admin/dashboard/overview?${RANGE}`);
    expect(body.byProvider.map((p) => [p.provider, p.requests])).toEqual([['mock', 102], ['mock-backup', 3]]);
    expect(body.byModel[0]).toMatchObject({ model: 'mock-2', requests: 3 }); // most expensive first
    expect(body.byProject.map((p) => [p.name, p.requests])).toEqual([['beta', 3], ['alpha', 102]]);
    expect(body.errorsByCode).toHaveLength(2);
    expect(body.errorsByCode).toEqual(expect.arrayContaining([
      { code: 'provider_timeout', count: 1 },
      { code: 'rate_limited', count: 1 },
    ]));
  });

  it('filters by projectId', async () => {
    const { body } = await get(`/admin/dashboard/overview?${RANGE}&projectId=${beta.id}`);
    expect(body.totals).toMatchObject({ requests: 3, errors: 0, fallbacks: 3 });
    expect(body.byProject).toHaveLength(1);
  });

  it('returns zeros for an empty window', async () => {
    const { body } = await get('/admin/dashboard/overview?from=2020-01-01&to=2020-01-02');
    expect(body.totals).toMatchObject({ requests: 0, errorRate: 0, costUsd: 0, latencyMs: { p50: null, p95: null, p99: null } });
  });
});

describe('GET /admin/dashboard/timeseries', () => {
  it('returns one point per hour, including empty buckets', async () => {
    const res = await get(`/admin/dashboard/timeseries?${RANGE}&bucket=hour`);
    expect(res.status).toBe(200);
    expect(res.body.points.map((p) => [p.t, p.requests, p.errors])).toEqual([
      ['2026-12-10T10:00:00.000Z', 100, 0],
      ['2026-12-10T11:00:00.000Z', 2, 2],
      ['2026-12-10T12:00:00.000Z', 3, 0],
    ]);
  });

  it('fills gaps with zeros at minute resolution', async () => {
    const { body } = await get(`/admin/dashboard/timeseries?from=${at(128).toISOString()}&to=${at(134).toISOString()}&bucket=minute&projectId=${beta.id}`);
    expect(body.points.map((p) => p.requests)).toEqual([0, 0, 1, 1, 1, 0]);
  });

  it('rejects ranges too long for the bucket size, and bad input', async () => {
    expect((await get('/admin/dashboard/timeseries?from=2026-01-01&to=2026-01-03&bucket=minute')).status).toBe(400);
    expect((await get('/admin/dashboard/timeseries?bucket=week')).status).toBe(400);
    expect((await get('/admin/dashboard/overview?projectId=nope')).status).toBe(400);
  });

  it('requires the admin token', async () => {
    expect((await request(app).get('/admin/dashboard/overview')).status).toBe(401);
  });
});

describe('truncate', () => {
  it('matches UTC bucket starts', () => {
    const d = new Date('2026-12-10T10:47:31.5Z');
    expect(truncate(d, 'minute').toISOString()).toBe('2026-12-10T10:47:00.000Z');
    expect(truncate(d, 'hour').toISOString()).toBe('2026-12-10T10:00:00.000Z');
    expect(truncate(d, 'day').toISOString()).toBe('2026-12-10T00:00:00.000Z');
  });
});
```

Seeds usage rows with known latencies, statuses, providers, projects and timestamps, then checks:

- **totals:** error rate, **percentiles computed over successes only** (the slow errors don't affect p95), fallback count;
- **breakdowns:** by provider, by model, by project **with names** (the `$lookup` works), errors by code;
- the `projectId` filter;
- an empty window returns **zeros**, not errors;
- **time series:** one point per hour including **empty buckets** (gap filling), and per minute;
- ranges too long for the bucket size → 400; bad input → 400;
- the admin token is required;
- `truncate` matches UTC bucket starts.

The React app has no automated tests in this project (it's a thin view over a tested API; it was checked by hand in the browser). Adding React Testing Library tests would be a good extension.

```bash
npm run test:run
```

---

## 7. Run it yourself

```bash
npm run build:dashboard   # builds dashboard/dist
npm run dev               # restart the gateway so it sees the build
```

Open <http://localhost:3000/dashboard>, paste your `ADMIN_API_KEY`. Generate traffic in another terminal so there's something to see:

```bash
for i in $(seq 1 50); do
  curl -s -o /dev/null localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
    -d '{"model":"mock-1","messages":[{"role":"user","content":"hello"}]}'
done
```

With `CHAOS_ENABLED=true`, break `mock` at 50% and watch the error rate, "served by fallback", and the provider health panel react.

**Developing the dashboard** with hot reload: keep the gateway running on 3000, then `cd dashboard && npm run dev` and open <http://localhost:5173/dashboard/>. Vite proxies `/admin` calls to the gateway.

The raw API: `curl -s "localhost:3000/admin/dashboard/overview" -H "Authorization: Bearer $ADMIN"`.

---

## 8. Commits

```text
feat(dashboard): add overview and time-series analytics with p50/p95/p99 latency, breakdowns and failover counts
feat(dashboard): add a React dashboard (SVG charts, breakdowns, provider health) served at /dashboard
```

**Next:** [Chapter 10 · M9: Production](10-M9-production.md)
