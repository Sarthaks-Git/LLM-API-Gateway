# M3: Usage and Cost Logging

> **Milestone 3 of 10.** Every `/v1/chat` attempt, successful or not, now becomes a **usage log** row with tokens, cost, latency and outcome. Rows are written **off the request path** in batches. Admins and clients can ask "how much did we use and spend?", answered by a MongoDB **aggregation pipeline**.

After reading this you should be able to:

- Explain why money must never be a float, and how integer **nano-USD** fixes it.
- Explain **write-behind** logging: why it's faster, what it risks, and how we bound that risk.
- Explain how one `res.once('close')` hook logs successes, errors *and* disconnects.
- Read and write a `$match → $group → $sort` aggregation, and say why `$match` goes first.
- Explain compound indexes and **TTL** indexes.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M0–M1 | Pipeline, config, projects, API keys, `req.auth` |
| M2 | Model catalog with prices, adapters (mock, Gemini), `POST /v1/chat` |
| **M3** | **`UsageLog` collection, cost in nano-USD, batched recorder, `trackUsage` middleware, usage reports** |

A gateway that can't tell you *who spent what* isn't much use to the people paying the bill. M3 also lays groundwork: the dashboard (M8) reads these rows, and budgets (M6) use the same cost function.

```mermaid
flowchart LR
  C[Client] --> CH["/v1/chat"]
  CH -->|"res 'close'"| T[trackUsage]
  T -->|"record() - instant, in memory"| Q[(in-memory queue)]
  Q -->|"insertMany every 1 s or 100 rows"| DB[(MongoDB usagelogs)]
  DB --> AGG["aggregation:<br/>GET /admin/projects/:id/usage<br/>GET /v1/usage"]
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class T,Q,DB,AGG new
```

## 2. Concepts

### 2.1 Never store money as a float

Computers store `number` as binary floating point (IEEE-754 double). Most decimal fractions can't be represented exactly: `0.1 + 0.2 === 0.30000000000000004`. One request costing `$0.0000003` looks harmless, but summing millions of slightly-wrong values drifts.

The standard fix is to count in **integer minor units**: banks use paise/cents, and we use **nano-dollars** (1 USD = 10⁹ nano-USD) because LLM requests cost tiny fractions of a cent. Prices are "USD per 1M tokens", so:

```
cost per token in nano-USD = price × 1000
e.g. $0.10 / 1M tokens = 100 nano-USD per token
```

We only convert to a decimal number at the very edge, for display (`costUsd`). A test adds the same cost 1,000,000 times and checks the total is **exactly** $0.30.

📺 [Computerphile: Floating point numbers](https://www.youtube.com/watch?v=PZRI1IfStY0) · [b001: Why is this happening? Floating point approximation](https://www.youtube.com/watch?v=2gIxbTn7GSc)

### 2.2 Write-behind (asynchronous, batched) logging

**Option A**: `await UsageLog.create(row)` before replying. Every client waits for an extra DB write, and if Mongo is slow, *chat* becomes slow.

**Option B (ours)**: `record(row)` pushes into an in-memory array and returns instantly. A timer (every 1 s) or a size trigger (100 rows) writes the whole batch with **one** `insertMany`. That's called **write-behind**: the write happens *behind* the response.

| | Inline write | Write-behind |
|---|---|---|
| Added latency per request | one DB round-trip | ~0 |
| DB load | 1 insert per request | 1 insert per ~100 requests |
| Risk | none | rows in memory can be lost on a hard crash |

How we bound the risk:
- **Graceful shutdown** calls `recorder.stop()`, which flushes before Mongo is closed.
- **Failed flushes** put the batch back and retry next tick.
- **Bounded queue** (`maxQueue` 10,000): if Mongo is down for a long time we drop the *oldest* rows (with a warning) rather than grow until the process runs out of memory.
- **No overlapping flushes**: a second `flush()` joins the running one.

This is fine for analytics. It is **not** fine for money *enforcement*, which is why budgets (M6) check Redis synchronously.

📺 [Redis: Write-behind pattern](https://www.youtube.com/watch?v=zLlPLl3MXEQ) · [Lazy Programmer: Caching strategies (write-through vs write-back)](https://www.youtube.com/watch?v=Cm7gem9mBeg)

### 2.3 Why this doesn't block: the event loop

Node runs your JavaScript on one thread. `record()` is a synchronous array push, microseconds long. `insertMany` is I/O: Node hands it to the OS/driver and keeps serving other requests until the result comes back. `timer.unref()` tells Node "don't keep the process alive just for this timer".

📺 [Lydia Hallie: JavaScript visualized, the event loop](https://www.youtube.com/watch?v=eiC58R16hb8) · [Akshay Saini: Event loop from scratch (Namaste JavaScript)](https://www.youtube.com/watch?v=8zKuNo4ay8E)

### 2.4 Logging every outcome with one hook

Instead of try/catch around every route, `trackUsage` subscribes to the response's **`close`** event, which fires exactly once whether the response succeeded, the error handler sent an error, or the client hung up. Everyone else leaves facts in `res.locals`:

| Who | Sets |
|---|---|
| chat route (via `onResolved`) | `res.locals.model`, `res.locals.provider`, as soon as the model is resolved, so failed calls still know which provider |
| chat route (after success) | `res.locals.usage` |
| `errorHandler` | `res.locals.errorCode` |

`res.writableFinished === false` at `close` means the client disconnected before we finished → logged as `client_disconnected`. `trackUsage` sits *before* `validate`, so even rejected requests are logged; unauthenticated ones aren't (no project to bill).

### 2.5 Aggregation pipelines

An aggregation is a list of **stages**. Documents flow through them like water through filters.

```mermaid
flowchart LR
  A["usagelogs<br/>(all projects, all time)"] --> M["$match<br/>projectId = X<br/>createdAt in range"]
  M --> G["$group by model<br/>$sum requests, tokens, cost<br/>$cond for errors"]
  G --> S["$sort cost desc"]
  S --> R["2-3 summary docs<br/>→ API response"]
```

- **`$match` first**: it can use an index, and every later stage then handles fewer documents.
- **`$group`** with accumulators: `$sum: 1` counts, `$sum: '$field'` adds, `$cond` counts only errors.
- The database does the maths and returns a handful of documents instead of shipping thousands of rows to Node.

📺 [Chai aur Code: MongoDB aggregation pipelines (Hindi)](https://www.youtube.com/watch?v=fDTf1mk-jQg) · [Engineering Digest: The ultimate MongoDB aggregation guide](https://www.youtube.com/watch?v=MWmMvudBgFU)

### 2.6 Compound and TTL indexes

- **`{ projectId: 1, createdAt: -1 }`**: a *compound* index. Mongo can jump straight to "project X, newest first" without scanning other projects' rows. Order matters: equality field (`projectId`) first, then the range/sort field (`createdAt`).
- **`{ createdAt: 1 }` with `expireAfterSeconds`**: a **TTL index**. A background job in MongoDB deletes documents once `createdAt` is older than the retention period (`USAGE_RETENTION_DAYS`, default 90). Logs can't grow forever, with no cron job to maintain. (It runs about once a minute, so deletion isn't instant.)

📺 [Bro Code: MongoDB indexes explained](https://www.youtube.com/watch?v=ZoxmVjc4Xdg) · [Engineering Digest: Master MongoDB indexing](https://www.youtube.com/watch?v=yo6ZXsgsyBA) · [Vladsave Coding: TTL indexes](https://www.youtube.com/watch?v=66JeWdsfLHc) · [procademy: TTL index](https://www.youtube.com/watch?v=0ddJm-V-9O8)

### 2.7 Tenant isolation in reports

`GET /v1/usage` takes the project id **from the authenticated key** (`req.auth.projectId`), never from the URL or query. A client therefore can't read another project's usage by changing an id. That bug class is called IDOR (insecure direct object reference).

## 3. Architecture

```mermaid
flowchart TB
  subgraph Request path
    AK[authKey] --> TU["trackUsage<br/>(hooks res 'close')"]
    TU --> SC[requireScope] --> V[validate] --> CH[chat handler]
    CH -->|res.locals.model/provider/usage| TU
    EH[errorHandler] -->|res.locals.errorCode| TU
  end
  TU -->|record| REC[usageRecorder<br/>queue ≤ 10k]
  REC -->|insertMany ordered:false| UL[(usagelogs<br/>idx projectId+createdAt<br/>TTL createdAt)]
  UL --> US[usage.service<br/>aggregate]
  US --> R1["GET /admin/projects/:id/usage"]
  US --> R2["GET /admin/projects/:id/usage/logs"]
  US --> R3["GET /v1/usage (own project)"]
  SRV[server.js shutdown] -->|"stop() = final flush"| REC
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class TU,REC,UL,US,R1,R2,R3 new
```

`UsageLog` fields: `projectId, keyId, requestId, model, provider, status (success/error), httpStatus, errorCode, promptTokens, completionTokens, totalTokens, costNanoUsd, latencyMs, stream, createdAt`.

## 4. Request flows

```mermaid
sequenceDiagram
  participant C as Client
  participant R as /v1/chat
  participant T as trackUsage
  participant Q as recorder queue
  participant DB as MongoDB
  C->>R: POST /v1/chat
  R->>R: resolve model (res.locals.model/provider)
  R->>R: provider call → usage
  R-->>C: 200 + X-Gateway-Cost-Usd
  R->>T: res 'close'
  T->>Q: record(row) (sync, ~µs)
  Note over Q: up to 1 s later, or at 100 rows
  Q->>DB: insertMany([...rows], ordered:false)
```

## 5. Code walkthrough (read in this order)

### ① `src/lib/cost.js`
`costNanoUsd(price, usage) = round(prompt × input × 1000 + completion × output × 1000)`. `nanoToUsd` for display only.

### ② `src/models/UsageLog.js`
Schema plus two indexes: compound `{projectId, createdAt:-1}` and TTL on `createdAt` (from `USAGE_RETENTION_DAYS`). `versionKey: false` because log rows are never updated.

### ③ `src/services/usageRecorder.js`
`record` (push + cap + size trigger), `flush` (swap the queue out, `insertMany`, put back on failure, single-flight), `stop` (clear timer, final flush). Everything is injected (`model`, intervals), so tests use a fake model with a `vi.fn()` `insertMany`.

### ④ `src/middleware/trackUsage.js`
Measures latency, waits for `res.once('close')`, builds the row from `req.auth` + `res.locals`, prices it with the catalog.

### ⑤ Changes in `errorHandler.js`, `chat.service.js`, `v1.routes.js`
`res.locals.errorCode = code`; `runChat({ onResolved })`; route chain `trackUsage → requireScope → validate → handler`; new header `X-Gateway-Cost-Usd`.

### ⑥ `src/services/usage.service.js` + `schemas/common.js`
`resolveRange` (default 30 days), `summarizeUsage` (`$match → $group → $sort`, totals summed in nano-USD, then converted), `listUsageLogs` (newest first, optional `status`, never exposes `_id`/`costNanoUsd` raw). `rangeQuery` validates ISO dates, `from < to`, max 366 days.

### ⑦ `src/app.js` + `src/server.js`
`createApp({ usageRecorder })`, stored on `app.locals`; on SIGTERM the server stops accepting connections, **flushes usage**, then closes Mongo.

### ⑧ Tests (124 total)
`cost.test.js` (exactness), `usageRecorder.test.js` (batching, timer, retry, cap, single-flight, stop), `usage.tracking.test.js` (success/cost/errors/unauthenticated via real HTTP), `usage.reports.test.js` (aggregation numbers, date range, validation, tenant isolation).

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| Integer nano-USD | Float USD, Decimal128 | Exact sums, plain JS numbers, also usable with Redis `INCRBY` in M6 |
| Write-behind batching | Inline `create`, message queue (Kafka/BullMQ) | Zero added latency, no new infrastructure; acceptable loss window for analytics |
| Drop oldest when the queue is full | Unbounded, drop newest, block requests | Protects the process; newest data is most useful |
| Log failures too | Only successes | Error rates per model/provider are what you debug with (and M7 relies on them) |
| `res 'close'` hook | try/catch in each route | One place; catches disconnects too |
| TTL index retention | Cron cleanup job, keep forever | Built into MongoDB, nothing to run |
| Aggregation in Mongo | Load rows and sum in JS | Less data over the wire, uses indexes |
| Client usage from `req.auth.projectId` | `?projectId=` | Prevents IDOR |

## 7. Failure cases

| Situation | Result |
|---|---|
| Mongo down during flush | Batch re-queued, retried every second, warning logged |
| Mongo down for a long time | Queue capped at 10,000; oldest rows dropped with a warning |
| SIGTERM / deploy | Final flush before Mongo disconnects |
| Hard crash (kill -9, OOM) | Up to ~1 s of rows lost (accepted trade-off) |
| Client disconnects mid-request | Row with `errorCode: client_disconnected` |
| Invalid model name | Row with `model: "<what they sent>"` (truncated to 100 chars), `unknown_model` |
| `from` after `to`, range > 366 days, bad date | 400 `validation_error` |
| Usage for unknown project | 404 `project_not_found` |

## 8. Run it yourself

```bash
npm run dev
# make a few calls with your key (see M2), then:
curl -s localhost:3000/v1/usage -H "Authorization: Bearer $KEY"
curl -s "localhost:3000/admin/projects/$PROJECT_ID/usage?from=2026-12-01" -H "Authorization: Bearer $ADMIN_API_KEY"
curl -s "localhost:3000/admin/projects/$PROJECT_ID/usage/logs?status=error&limit=5" -H "Authorization: Bearer $ADMIN_API_KEY"
```

Experiments:
1. In `mongosh`: `db.usagelogs.getIndexes()`. Find the TTL index and its `expireAfterSeconds`.
2. `db.usagelogs.find({projectId: ObjectId("...")}).sort({createdAt:-1}).explain("executionStats")`. Is it an `IXSCAN` or a `COLLSCAN`?
3. In the Node REPL: `0.1 + 0.2`, then `100 + 200` (nano-USD). Which is exact?
4. Stop MongoDB while the server runs, send chats, then start Mongo again. Did the rows arrive?
5. Start a slow request (`mock` with latency, or Gemini), press Ctrl+C on curl. Find the `client_disconnected` row.
6. Write your own aggregation: errors per `errorCode` for one project.

## 9. Interview Q&A

**Q: Why not store cost as a float in USD?**
A: Binary floats can't represent most decimal fractions exactly; summing millions of them drifts. Integer minor units (nano-USD here) sum exactly; convert only for display.

**Q: Why write logs asynchronously? What can go wrong?**
A: To keep a DB write off every request's latency and to batch inserts. The risk is losing buffered rows on a hard crash; we flush on graceful shutdown, retry failures, and bound the queue to protect memory.

**Q: Why is the queue bounded, and why drop the oldest?**
A: Unbounded buffering during a DB outage ends in an out-of-memory crash, which loses everything. Dropping the oldest keeps the process alive and the most recent data.

**Q: How do you log errors and client disconnects without try/catch everywhere?**
A: A middleware listens for the response `close` event, which fires once for every outcome. Handlers and the error handler write facts into `res.locals`; `writableFinished` tells us whether the response completed.

**Q: Why does `$match` come first in the pipeline?**
A: It can use an index and reduces the documents every later stage must process.

**Q: What is a TTL index and what are its limits?**
A: An index on a date field with `expireAfterSeconds`; MongoDB's background task deletes expired documents about every 60 seconds. Deletion isn't instant, and it only works on date fields.

**Q: How do you stop one client from reading another's usage?**
A: The project id comes from the authenticated key, never from user input.

**Q: Why use a message queue like Kafka instead?**
A: At larger scale you might: durability across crashes and multiple consumers. For one service, an in-process buffer avoids new infrastructure; the recorder interface means it could be swapped later.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| Nano-USD | 10⁻⁹ USD; integer unit for exact cost sums |
| Write-behind | Respond first, persist later in batches |
| Bounded queue | Buffer with a maximum size and an overflow policy |
| Single-flight | Concurrent callers share one in-progress operation |
| Aggregation pipeline | Ordered stages (`$match`, `$group`, `$sort`…) run inside MongoDB |
| Accumulator | `$sum`, `$avg`… inside `$group` |
| Compound index | Index over several fields, order matters |
| TTL index | Index that auto-deletes documents after a time |
| IDOR | Accessing another tenant's object by changing an id |

**Recap checklist:**
- [ ] I can compute the cost of 1,000 input + 500 output tokens at $0.10/$0.40 per 1M in nano-USD (answer: 300,000).
- [ ] I can explain the write-behind trade-off and our four safety nets.
- [ ] I can explain how `trackUsage` sees successes, errors and disconnects.
- [ ] I can write a `$match/$group/$sort` pipeline from memory.
- [ ] I can explain both indexes on `usagelogs`.
