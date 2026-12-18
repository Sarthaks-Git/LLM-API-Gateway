# M8: Dashboard (analytics API + React dashboard)

> **Milestone 8 of 10.** The gateway has been logging every request since M3. M8 turns those rows into answers: *how much traffic, how many errors, how fast, how much money, which provider, how often did failover save us?* It adds two admin endpoints that do all the math **inside MongoDB**, and a small **React dashboard** served by the gateway at `/dashboard`.

After reading this you should be able to:

- Explain **p50 / p95 / p99** and why averages hide problems.
- Read and write an aggregation with **`$match` → `$facet` → `$group` → `$percentile` / `$dateTrunc` / `$lookup`**.
- Explain why time series need **gap filling**, and how **bucket size limits** keep responses small.
- Explain how the dashboard authenticates and why the token lives in **sessionStorage**.
- Explain the caching headers for a built single-page app.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M3 | `usagelogs`: one row per request (tokens, cost, latency, status, errorCode), `{projectId, createdAt}` + TTL indexes, per-project summary |
| M7 | Failover; now each row also stores `fallbackFrom` |
| **M8** | **`/admin/dashboard/overview` and `/admin/dashboard/timeseries` (gateway-wide or per project), React dashboard at `/dashboard`** |

## 2. Concepts

### 2.1 Percentiles, not averages

Ten requests take 100 ms, one takes 10 s. The **average** is about 1 s, which describes none of them. **Percentiles** describe the distribution:

- **p50 (median):** half the requests were faster. The "typical" experience.
- **p95:** 1 in 20 requests was slower. What a user notices regularly.
- **p99:** 1 in 100 was slower. The **tail**. At scale, every heavy user hits it.

LLM latency has a long tail (long answers, slow providers, retries), so the dashboard shows p50/p95/p99. **Only successful requests** are counted: a 2 ms `400 unknown_model` or a 30 s timeout would distort "how fast are answers" (errors have their own rate).

📺 [Hussein Nasser: Percentile tail latency](https://www.youtube.com/watch?v=3JdQOExKtUY) · [ByteMonk: P90, P95, P99](https://www.youtube.com/watch?v=lJ4NEMNBeS4)

### 2.2 `$percentile` in MongoDB

MongoDB 7.0 added a `$percentile` accumulator:

```js
latency: { $percentile: { input: { $cond: [{ $eq: ['$status', 'success'] }, '$latencyMs', null] },
                          p: [0.5, 0.95, 0.99], method: 'approximate' } }
```

`null` inputs are ignored (that's how errors are excluded). `approximate` uses a sketch algorithm (t-digest), so it doesn't need to sort every value in memory. The alternative (fetching all latencies into Node and sorting them) would move megabytes over the network for one number.

### 2.3 One query, many answers: `$facet`

The overview needs totals, plus breakdowns by provider, model, project and error code. They all start from the **same** filtered rows. `$facet` runs several sub-pipelines on one `$match` result, in **one** round trip:

```js
[{ $match: { createdAt: { $gte: from, $lt: to }, projectId? } },
 { $facet: {
     totals:       [{ $group: { _id: null, ...sums } }],
     byProvider:   [{ $group: { _id: '$provider', ...sums } }, { $sort: { requests: -1 } }],
     byModel:      [...],
     byProject:    [{ $group: ... }, { $sort }, { $limit: 10 },
                    { $lookup: { from: 'projects', localField: '_id', foreignField: '_id', as: 'project' } }],
     errorsByCode: [{ $match: { status: 'error' } }, { $group: { _id: '$errorCode', count: { $sum: 1 } } }] } }]
```

`$lookup` (a join) runs **after** `$limit`, so it joins 10 rows, not millions.

📺 [Chai aur Code: Learn MongoDB aggregation pipelines](https://www.youtube.com/watch?v=fDTf1mk-jQg)

### 2.4 Time series: `$dateTrunc` + gap filling

```js
{ $group: { _id: { $dateTrunc: { date: '$createdAt', unit: 'hour', timezone: 'UTC' } }, ...sums } }
```

This rounds every timestamp down to its hour, minute or day bucket. MongoDB only returns buckets that **have** rows, so an hour with no traffic is simply missing. A chart would draw a straight line across that gap, as if traffic continued. The service fills every bucket from `from` to `to`, using zeros where there's no data (and `null` latency, which the chart draws as a break).

**Bucket limits** (minute ≤ 1 day, hour ≤ 62 days, day ≤ 366 days) cap a response at about 1,500 points. That protects both the database and the browser.

### 2.5 Indexes behind the queries

| Query | Index used |
|---|---|
| Gateway-wide window | `{createdAt: 1}`: the **TTL index** from M3 doubles as a normal index |
| One project's window | `{projectId: 1, createdAt: -1}` (M3) |

No new index was needed. Check it with `db.usagelogs.explain('executionStats').aggregate([...])`: you want `IXSCAN`, not `COLLSCAN`.

📺 [Engineering Digest: MongoDB indexing](https://www.youtube.com/watch?v=yo6ZXsgsyBA)

### 2.6 The dashboard app

- **Vite + React**, no UI or chart library. Charts are hand-written SVG (`LineChart.jsx`, ~150 lines), so you can read every line.
- **Same origin:** the gateway serves `dashboard/dist` at `/dashboard`, and the page calls `/admin/*`, so no CORS is needed. In development, Vite (port 5173) proxies `/admin` to the gateway.
- **Auth:** you paste the admin token. It's kept in **sessionStorage**: per tab, gone when the tab closes, never sent automatically like a cookie (so there's no CSRF). A 401 logs you out.
- **Data loading:** `useEffect` + `fetch` for the 4 endpoints in parallel (`Promise.all`), refreshing every 30 s, re-run when the filters change.
- **Chart rules followed:** one y-axis per chart (requests and latency are separate charts); 2px lines; a legend for 2 series; a hover crosshair and tooltip; a "Show table" toggle on every chart (accessible numbers); colors as CSS variables with separate dark-mode steps; provider status shown with **icon + label**, not color alone.
- **Caching:** `index.html` → `Cache-Control: no-cache` (always revalidate, so new deploys show up). `assets/*.js|css` have content hashes in their names → `max-age=1 year, immutable`.

📺 [Net Ninja: Fetching data with useEffect](https://www.youtube.com/watch?v=qdCHEUaFhBk)

## 3. Architecture

```mermaid
flowchart LR
  B[Browser<br/>/dashboard] -->|static files| GW[Gateway<br/>express.static dashboard/dist]
  B -->|"Bearer ADMIN token<br/>GET /admin/dashboard/overview<br/>GET /admin/dashboard/timeseries<br/>GET /admin/providers/health"| GW
  GW --> DS[dashboard.service]
  DS -->|"$match → $facet / $dateTrunc<br/>$percentile, $lookup"| M[(MongoDB usagelogs<br/>+ projects)]
  GW --> PR[providerRouter.health]
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class B,DS new
```

## 4. Request flows

```mermaid
sequenceDiagram
  participant U as Browser
  participant G as Gateway
  participant M as MongoDB
  U->>G: GET /dashboard/ (index.html, no-cache)
  U->>G: GET /dashboard/assets/index-<hash>.js (immutable)
  Note over U: user pastes admin token → sessionStorage
  par every 30 s or on filter change
    U->>G: /admin/dashboard/overview?from&to&projectId
    G->>M: aggregate $match → $facet
    U->>G: /admin/dashboard/timeseries?...&bucket=hour
    G->>M: aggregate $match → $group $dateTrunc
    U->>G: /admin/providers/health
    U->>G: /admin/projects
  end
  G-->>U: JSON → tiles, charts, tables
```

## 5. Code walkthrough (read in this order)

### ① `src/schemas/common.js`: `dashboardQuery`
Optional `from`/`to`/`projectId`, `bucket` ∈ minute/hour/day, and the range limit per bucket.

### ② `src/services/dashboard.service.js`
Shared `sums` accumulators (requests, errors, tokens, cost, fallbacks, latency percentiles), `shape()` (error rate, USD, rounding), `overview()` (`$facet`), `timeseries()` (`$dateTrunc` + gap filling via `truncate()`).

### ③ `src/routes/admin.routes.js` + `src/app.js`
Two GET routes. `express.static` for `dashboard/dist` only if it has been built, with the caching headers above.

### ④ `src/middleware/trackUsage.js`, `UsageLog.js`, chat routes
`fallbackFrom` flows from `onResolved(model, requested)` → `res.locals` → the usage row.

### ⑤ `dashboard/src/`
`api.js` (token + fetch), `format.js`, `components/LineChart.jsx` (scales, ticks, gaps, crosshair, tooltip, table view), `components/Breakdown.jsx` (table with an inline magnitude bar), `App.jsx` (login, filters, tiles, charts, health, breakdowns), `styles.css` (color roles, light + dark).

### ⑥ Tests (219 total)
`dashboard.test.js` seeds known rows (latencies 1..100 ms, a 30 s timeout that must be ignored, fallbacks, two projects, one row outside the range) and checks totals, percentiles, error rate, every breakdown, project filter, empty window, hourly and per-minute buckets with zero-filled gaps, validation, and auth. `failover.test.js` checks that `fallbackFrom` is logged.

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| Aggregate in MongoDB | Load rows into Node | Less data over the wire; uses indexes |
| `$facet` | 5 separate queries | One scan of the matched rows, one round trip |
| Approximate `$percentile` | Exact (sort everything) | Constant memory; accurate enough for dashboards |
| Latency over successes only | All requests | Errors have their own metric |
| Gap filling in Node | `$densify` / `$fill` | Simple and explicit; easy to test |
| Same-origin static hosting | Separate frontend host + CORS | One deployable, no CORS config |
| sessionStorage token | localStorage; cookie | Short-lived per tab; no CSRF |
| Hand-written SVG charts | Chart library | Small bundle; every line is explainable |

## 7. Failure cases

| Situation | Result |
|---|---|
| No traffic in range | Zeros, `null` latency, "No data" tables |
| Range too long for bucket | 400 with a clear message |
| Bad `projectId` | 400 |
| Wrong/missing token | 401 → the dashboard returns to the login form |
| Dashboard not built | `/dashboard` → 404 (API unaffected) |
| MongoDB down | 500 from the endpoints; the dashboard shows "Could not load data" and keeps retrying every 30 s |
| Usage rows not flushed yet | Up to ~1 s behind (write-behind buffer, M3) |

## 8. Run it yourself

```bash
npm run build:dashboard          # installs + builds dashboard/dist
npm run dev                      # gateway on :3000
# open http://localhost:3000/dashboard and paste ADMIN_API_KEY

# or develop the UI with hot reload:
cd dashboard && npm run dev      # http://localhost:5173/dashboard/ (proxies /admin to :3000)

# raw API
curl -s "localhost:3000/admin/dashboard/overview" -H "Authorization: Bearer $ADMIN_API_KEY"
curl -s "localhost:3000/admin/dashboard/timeseries?bucket=minute&from=$(date -u -d '-1 hour' +%FT%TZ)" \
  -H "Authorization: Bearer $ADMIN_API_KEY"
```

Generate traffic (with `CHAOS_ENABLED=true`, add `{"failRate":0.6,"latencyMs":150}` on `mock`) and watch p95 and "Served by fallback" move.

Experiments:
1. Run the overview aggregation in `mongosh` with `.explain('executionStats')`. Which index is used? Remove the `$match` on `createdAt`: what changes?
2. Replace `$percentile` with `$avg` and send one 30 s request among 100 fast ones. Compare.
3. Remove the gap filling and look at the chart over a quiet hour.
4. Switch your OS to dark mode and compare the colors.
5. Open the "Show table" view with a screen reader or keyboard only.

## 9. Interview Q&A

**Q: Why p95/p99 instead of average latency?**
A: Averages are pulled by outliers and hide the distribution. p95/p99 show what the slowest 5% / 1% of users experience, and at scale those are many users.

**Q: How do you compute dashboard metrics efficiently?**
A: Filter first on an indexed time range (`$match`), compute all breakdowns in one pass with `$facet`, use approximate percentiles, limit before joining, and cap the number of time buckets.

**Q: Why fill gaps in a time series?**
A: Missing buckets aren't "no data", they're zero traffic. Without filling, a line chart interpolates across them and misrepresents what happened.

**Q: How does the dashboard authenticate?**
A: With the admin bearer token, entered by the user and kept in sessionStorage. Since it's same-origin and not a cookie, there's no CSRF and no CORS. For multiple operators you'd add real user accounts or SSO.

**Q: How do you cache a single-page app correctly?**
A: Hashed assets get long, immutable caching; the HTML entry point is `no-cache`, so a new deploy (new hashes) is picked up immediately.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| p50 / p95 / p99 | Value below which 50 / 95 / 99 % of observations fall |
| Tail latency | The slowest requests (p99 and above) |
| `$facet` | Several sub-pipelines over the same input |
| `$dateTrunc` | Round a date down to a unit (minute/hour/day) |
| `$lookup` | Join with another collection |
| Gap filling | Adding zero buckets where there's no data |
| t-digest | Sketch algorithm for approximate percentiles |
| Content hash | File name derived from its content; changes when it changes |

**Recap checklist:**
- [ ] I can explain why a 30 s timeout doesn't change p95 in our dashboard.
- [ ] I can write a `$facet` with two breakdowns from memory.
- [ ] I can explain the bucket limits and compute the max points for `hour` (62 × 24 = 1,488).
- [ ] I can explain where the admin token is stored and why.
- [ ] I can build and open the dashboard.
