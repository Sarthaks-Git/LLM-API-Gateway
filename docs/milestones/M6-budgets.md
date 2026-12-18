# M6: Budgets

> **Milestone 6 of 10.** Rate limits cap *speed*; budgets cap *money*. Each project can have a **monthly USD budget** with a policy: **block** (402), **downgrade** to a cheaper model, or **warn**. Every request **reserves** its worst-case cost atomically before it runs and **settles** the real cost after, so 50 concurrent requests can't all squeeze through the last few cents.

After reading this you should be able to:

- Explain the **reserve → settle** pattern and the overspending race it prevents.
- Estimate a request's worst-case cost and explain how far a budget can overshoot.
- Explain why Redis holds the live counter but MongoDB is the **source of truth**, and how the counter is rebuilt.
- Explain Lua vs `MULTI/EXEC` in Redis and when each is enough.
- Explain **402 Payment Required**, and why budgets **fail closed** while rate limits fail open.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M2–M4 | Chat, cost per request, streaming |
| M5 | Per-minute request and token limits in Redis |
| **M6** | **Monthly USD budgets: reserve/settle in Redis (Lua), seeded from usage logs, block/downgrade/warn policies, 402, budget reports** |

## 2. Concepts

### 2.1 The overspending race

Budget $1.00, spent $0.99. Fifty requests arrive at the same moment; each might cost $0.05. A naive check:

```js
if (spent + estimate <= limit) callProvider();   // all 50 read spent = 0.99 → all pass
```

All fifty see "$0.01 left, I fit", all run, and you spend $3.49 on a $1 budget. It's the same race as M5's rate limiter, and the same as overselling the last concert ticket or the last item in stock.

### 2.2 Reserve → settle

Like a hotel putting a hold on your card:

1. **Reserve** (before the provider call): atomically check `spent + reserved + estimate ≤ limit`; if yes, `reserved += estimate`.
2. **Run** the request.
3. **Settle** (after, always): `reserved −= estimate`, `spent += actual`.

Because `reserved` counts requests *in flight*, the 2nd…50th request see the money the 1st has already claimed. The check-and-reserve is a **Lua script** (atomic). The settle is two increments in a **`MULTI/EXEC` transaction** (no decision is made from read values, so a transaction is enough).

```mermaid
stateDiagram-v2
  [*] --> Reserve: request arrives
  Reserve --> Rejected: spent + reserved + estimate > limit
  Reserve --> Running: reserved += estimate
  Running --> Settled: response ends (success, error, disconnect)
  Settled --> [*]: reserved -= estimate, spent += actual
  Rejected --> [*]: 402 / downgrade / warn
```

📺 [Pop The Architect: Stop inventory race conditions](https://www.youtube.com/watch?v=DrWZHTT9rug) · [Arpit Bhayani: Distributed transactions, two-phase commit](https://www.youtube.com/watch?v=7FgU1D4EnpQ) · [Hello Interview: 2PC vs Saga](https://www.youtube.com/watch?v=DOFflggE_0Q)

Reserve/settle is a cousin of these ideas: a tentative "hold" step, then a confirming step that always runs.

### 2.3 What's the worst case for one request?

```
estimate = promptTokens(≈ chars/4) × inputPrice + (max_tokens ?? BUDGET_DEFAULT_MAX_TOKENS) × outputPrice
```

The answer can't exceed `max_tokens`, so the output part is a true upper bound when the client sets it. The prompt part is an estimate. If a request turns out more expensive than its estimate, settle records the real cost anyway; the budget can **overshoot by at most the in-flight requests' underestimate**, and the next request is then blocked. A test shows exactly this.

### 2.4 Redis is fast, MongoDB is the truth

Redis holds `budget:<project>:<YYYY-MM>` → `{spent, reserved, seeded}` (nano-USD integers). If Redis restarts, is flushed, or it's a new month, the key is missing. `ensureSeeded` then sets a `seeded` flag with **`HSETNX`** (only one caller in the whole cluster wins) and that winner loads the month-to-date sum from `usagelogs` (M3). Months are **UTC calendar months**, so every server agrees when one starts. Keys expire after 40 days.

This is a general pattern: **a fast derived counter that can always be rebuilt from a durable log.**

### 2.5 Lua vs MULTI/EXEC

| | `MULTI … EXEC` | Lua script |
|---|---|---|
| Atomic (nothing interleaves) | ✅ | ✅ |
| Can branch on values read inside | ❌ (commands are queued blindly) | ✅ |
| Use for | "always do these together" (settle) | "check, then maybe update" (reserve, token bucket) |

📺 [Raphael De Lio: Understanding transactions in Redis](https://www.youtube.com/watch?v=93MiCYL9OgE) · [Arpit Bhayani: How Redis implements transactions](https://www.youtube.com/watch?v=USZAZeuP8Iw)

### 2.6 Policies, and why 402

| Policy | Over budget → |
|---|---|
| `block` (default) | **402 Payment Required** `budget_exceeded`, with spent/reserved/budget in `details` |
| `downgrade` | Try `downgradeModel` (must be in the catalog): if its estimate fits, the request runs on it (`X-Budget-Downgraded-From`); else 402 |
| `warn` | Run anyway (forced reservation), `X-Budget-Warning: exceeded` |

402 is the most accurate status: the request is valid (not 400), the caller is authenticated and authorised (not 401/403), not too fast (not 429); **the money isn't there**. Every response on a budgeted project also carries `X-Budget-Remaining-Usd`, and `X-Budget-Warning: 83%` once usage passes `warnAtPercent`.

### 2.7 Fail closed for money

When Redis is down: rate limits **fail open** (M5), budgets **fail closed** by default (`BUDGET_FAIL_OPEN=false` → 503 `budget_unavailable`), **but only for projects that have a budget.** A budget is a promise to the person paying; a short outage is cheaper than an unbounded bill. Projects without budgets are unaffected.

## 3. Architecture

```mermaid
flowchart TB
  subgraph Pipeline ["/v1/chat pipeline"]
    direction LR
    AK[authKey<br/>req.auth.budget] --> TU[trackUsage] --> SC[requireScope] --> RL[rateLimit] --> V[validate] --> EB[enforceBudget] --> H[handler]
  end
  EB -->|"budgetReserve.lua"| R[("Redis<br/>budget:&lt;project&gt;:&lt;YYYY-MM&gt;<br/>spent · reserved · seeded")]
  EB -->|"on close: MULTI settle"| R
  R -.->|"missing key → HSETNX seeded → aggregate"| UL[(MongoDB usagelogs)]
  A["GET /admin/projects/:id/budget<br/>GET /v1/budget"] --> R
  A -.->|Redis down| UL
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class EB,R,A new
```

`projects.budget = { monthlyUsd (null = none), policy, warnAtPercent, downgradeModel }`.

## 4. Request flows

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant R as Redis
  participant P as Provider
  C->>G: POST /v1/chat (gemini-3-flash-preview, max_tokens 1000)
  G->>R: budgetReserve(limit, estimate)
  alt fits
    R-->>G: allowed (reserved += estimate)
    G->>P: chat
    P-->>G: answer + usage
    G-->>C: 200 + X-Budget-Remaining-Usd
    G->>R: MULTI reserved -= estimate, spent += actual EXEC
  else does not fit, policy downgrade
    R-->>G: denied
    G->>R: budgetReserve(limit, estimate for downgradeModel)
    R-->>G: allowed
    G->>P: chat on the cheaper model
    G-->>C: 200 + X-Budget-Downgraded-From
  else does not fit, policy block
    G-->>C: 402 budget_exceeded
  end
```

## 5. Code walkthrough (read in this order)

### ① `src/lib/lua/budgetReserve.lua`
Reads `spent`/`reserved`, allows if `spent + reserved + estimate ≤ limit` (or `force`), `HINCRBY reserved`, `EXPIRE`. Returns `{allowed, spent, reserved}`.

### ② `src/services/budget.service.js`
`monthOf` (UTC), `spentFromLogs` (aggregation), `createBudgetService`: `ensureSeeded` (`HSETNX` flag), `reserve`, `settle` (MULTI), `status`. `budgetReport` (Redis, falls back to Mongo) for the endpoints; `usdToNano`.

### ③ `src/models/Project.js`, `admin.schemas.js`, `projects.service.js`
`budget` subdocument; `.strict()` schema, `downgradeModel` must exist in the catalog; "downgrade needs a model" is checked in the service because it depends on stored values; `publicBudget`; dotted partial updates now cover `budget` too.

### ④ `src/middleware/enforceBudget.js`
Skip if no budget / unknown model → estimate → reserve → downgrade / warn → 402 → headers → `res.once('close')` settle with the price of the model that actually ran (`res.locals.model`).

### ⑤ Wiring
`authKey` adds `req.auth.budget`; `createApp({ budgetOptions })`; routes `GET /admin/projects/:id/budget`, `GET /v1/budget`; config `BUDGET_FAIL_OPEN`, `BUDGET_DEFAULT_MAX_TOKENS`.

### ⑥ Tests (174 total)
`budget.service.test.js`: allow/deny, settle, **50 concurrent reservations → exactly 10 allowed**, force, re-seed from logs (ignoring other months and projects), TTL. `budget.http.test.js`: settings CRUD, block → 402 (with the bounded overshoot), concurrent requests, warn, downgrade, warn threshold header, no-budget projects untouched, `/v1/budget`, fail closed/open with a dead Redis.

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| Reserve → settle | Check-then-spend; settle-only | Prevents concurrent overspend |
| Worst-case estimate from `max_tokens` | Average estimate | Upper bound on output cost; prompt estimated |
| Redis counter + Mongo as truth | Mongo only (`$inc`); Redis only | Speed + atomic Lua, and rebuildable if Redis loses data |
| `HSETNX` seeding flag | Seed on every miss | One loader per month across the cluster |
| UTC calendar months | Rolling 30 days | Matches billing; simple keys |
| 402 | 429, 403 | Says precisely "out of money" |
| Fail closed (budgeted projects) | Fail open | A budget is a spending promise |
| Settle in `MULTI` | Lua | No decision needed, so a transaction is enough |

## 7. Failure cases

| Situation | Result |
|---|---|
| Over budget, `block` | 402 `budget_exceeded` with details |
| Over budget, `downgrade`, cheaper model fits | 200 on the cheaper model + `X-Budget-Downgraded-From` |
| Over budget, `downgrade`, nothing fits | 402 |
| Over budget, `warn` | 200 + `X-Budget-Warning: exceeded` |
| Actual cost > estimate | Overshoot bounded by in-flight requests; next request blocked |
| Provider error / disconnect | Settle frees the reservation; actual = 0 (or the streamed estimate) |
| Redis down, budgeted project | 503 `budget_unavailable` (or allowed if `BUDGET_FAIL_OPEN=true`) |
| Redis down, budget report | Falls back to Mongo usage logs |
| Redis flushed mid-month | Next request re-seeds from usage logs (rows still in the write-behind buffer may be missed by ≤1 s) |
| New month | New key, re-seeded (0) |

## 8. Run it yourself

```bash
# give a project a tiny budget with downgrade to the free mock model
curl -s -X PATCH localhost:3000/admin/projects/$PROJECT_ID -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"budget":{"monthlyUsd":0.001,"policy":"downgrade","downgradeModel":"mock-1"}}'

# ask for Gemini with a big max_tokens: the estimate doesn't fit → downgraded
curl -s -D - localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"gemini-3-flash-preview","max_tokens":2000,"messages":[{"role":"user","content":"hi"}]}' | grep -iE "^HTTP|x-budget|\"model\""

curl -s localhost:3000/v1/budget -H "Authorization: Bearer $KEY"
redis-cli HGETALL budget:$PROJECT_ID:$(date -u +%Y-%m)
```

Experiments:
1. Switch the policy to `block` and repeat. Read the 402 `details`.
2. Delete the Redis key (`redis-cli DEL budget:...`) and call `/v1/budget`. Where did `spentUsd` come from?
3. Write a Node script that fires 20 requests in parallel at a nearly exhausted budget. How many pass? Now replace the Lua reserve with a GET + SET in Node and repeat.
4. Stop Redis and call chat on a budgeted project, then on one without a budget.
5. Leave out `max_tokens`. Which number does the estimate use?

## 9. Interview Q&A

**Q: How do you enforce a spending limit under concurrency?**
A: Reserve the worst-case cost atomically before doing the work (check `spent + reserved + estimate ≤ limit` and increment `reserved` in one Lua script), then settle the actual cost afterwards. Reservations make in-flight requests visible to each other.

**Q: Can the budget still be exceeded?**
A: Only by how much in-flight requests' actual cost exceeds their estimates. Output is bounded by `max_tokens`; the prompt is estimated. After that, everything is blocked. To make it strict, require `max_tokens` and count prompt tokens exactly.

**Q: What if Redis loses the counter?**
A: MongoDB usage logs are the source of truth. On a missing key, one caller (`HSETNX` flag) rebuilds month-to-date spend from the logs.

**Q: Why Lua for reserve but MULTI for settle?**
A: Reserve must decide based on current values, which needs a script. Settle just applies two increments together; a transaction guarantees nothing interleaves.

**Q: Why does the rate limiter fail open but budgets fail closed?**
A: Different risk. A few minutes without rate limits is a minor risk; spending without a budget check breaks a financial promise. Both are configurable.

**Q: Why 402?**
A: The request is valid and authorised and not too frequent; it's refused for lack of funds, which is literally "Payment Required".

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| Budget | Max spend per project per UTC calendar month |
| Reservation | Temporary hold of the worst-case cost |
| Settle | Release the hold and record the real cost |
| Worst-case estimate | Prompt estimate + `max_tokens` × output price |
| Source of truth | The durable data a cache/counter can be rebuilt from |
| `HSETNX` | Set a hash field only if it doesn't exist (one winner) |
| `MULTI/EXEC` | Redis transaction: queued commands run together |
| 402 | Payment Required |
| Downgrade | Serve with a cheaper model instead of refusing |

**Recap checklist:**
- [ ] I can explain the 50-requests-at-$0.99 race and how `reserved` fixes it.
- [ ] I can compute an estimate for 400 prompt chars + `max_tokens` 500 on a $0.10/$0.40 model (100 × 100 + 500 × 400 = 210,000 nano-USD).
- [ ] I can explain how the counter is rebuilt after Redis loses it.
- [ ] I can explain the three policies and the headers each produces.
- [ ] I can defend fail-closed for budgets.
