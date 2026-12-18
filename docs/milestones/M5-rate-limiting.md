# M5: Redis Rate Limiting

> **Milestone 5 of 10.** Each project now has **requests-per-minute** and **tokens-per-minute** limits, enforced by a **token bucket** that runs as a **Lua script inside Redis**: atomic, shared by every gateway instance, with no race conditions. Over-limit requests get **429 + `Retry-After`**. Failed API-key attempts are throttled per IP. If Redis goes down, the gateway **fails open** (or closed, configurable).

After reading this you should be able to:

- Compare fixed window, sliding window and token bucket, and justify the token bucket.
- Explain the read-modify-write **race condition** and why Lua scripts fix it.
- Explain **post-paid token limits**: why LLM tokens can't be checked up front, and how debt works.
- Explain fail-open vs fail-closed and when each is right.
- Explain `X-Forwarded-For`, `trust proxy`, and why getting it wrong is a security bug.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M0–M2 | Pipeline, keys, adapters, `/v1/chat` |
| M3–M4 | Usage/cost logs, SSE streaming |
| **M5** | **Per-project RPM + TPM limits (Redis + Lua token bucket), 429 + `Retry-After` + rate-limit headers, failed-auth throttling per IP, fail-open/closed, `trust proxy`** |

Why limits? One buggy client in a loop can burn your provider quota (so *every* project gets 429s from Gemini) and your money. Limits contain the blast radius to the project that misbehaves.

## 2. Concepts

### 2.1 Rate-limiting algorithms

| Algorithm | Idea | Problem |
|---|---|---|
| **Fixed window** | Count per calendar minute (`INCR key:12:05`) | Burst at the boundary: 60 at 12:05:59 + 60 at 12:06:00 = 120 in 2 s |
| **Sliding log** | Store every request timestamp, count the last 60 s | Exact, but memory grows with traffic |
| **Sliding window counter** | Weighted mix of current + previous window | Approximate, cheap |
| **Token bucket** ✅ | A bucket of `capacity` tokens refills continuously at `capacity/60` per second; each request takes one | Allows short bursts up to capacity, smooth long-run rate, **two numbers of state** |
| Leaky bucket | Requests drain from a queue at a fixed rate | Smooths output, adds queueing delay |

We store just `{tokens, ts}` per bucket. Refill is computed lazily: `tokens = min(capacity, tokens + elapsed × rate)` whenever the bucket is touched. No background timers.

```mermaid
flowchart LR
  R["refill: capacity/60 per second"] --> B[("bucket<br/>tokens ≤ capacity")]
  B -->|"tokens ≥ 1 → take 1"| A[request allowed]
  B -->|"tokens < 1"| D["429<br/>Retry-After = time to 1 token"]
```

📺 [ByteByteGo: Rate limiter system design](https://www.youtube.com/watch?v=YXkOdWBwqaA) · [Hello Interview: Design a distributed rate limiter](https://www.youtube.com/watch?v=MIJFyUPG4Z4) · [Tech Dummies: Token bucket, leaky bucket, sliding logs](https://www.youtube.com/watch?v=mhUQe4BKZXs) · [Piyush Garg: Master rate limiting (Hindi)](https://www.youtube.com/watch?v=CVItTb_jdkE)

### 2.2 The race condition, and why Lua

Naive Node code:

```js
const tokens = await redis.get(key);         // both instances read 1
if (tokens >= 1) await redis.set(key, tokens - 1); // both allow!
```

Two gateway instances (or two concurrent requests in one) can both read "1 left" before either writes. That's a **race condition**: a read-modify-write that isn't atomic.

Redis is single-threaded and runs a **Lua script as one atomic unit**: no other command runs between its `HMGET` and `HSET`. Our test fires **100 concurrent requests at a limit of 50 and asserts exactly 50 succeed**.

Extras inside the script:
- **`redis.call('TIME')`**: uses Redis' clock, not each app server's (their clocks can drift apart).
- **`PEXPIRE`**: deletes idle buckets after the time they'd need to be full again; deleting a full bucket changes nothing.
- ioredis `defineCommand` loads the script once and then calls it by SHA1 (**`EVALSHA`**), so the script text isn't re-sent per request.

📺 [Core Dumped: Race conditions](https://www.youtube.com/watch?v=bhpzTWtee2A) · [Chai aur Code: What is a race condition (Hindi)](https://www.youtube.com/watch?v=NjEYntQK0Jo) · [Yatharth Verma: Redis Lua scripting (EVAL, KEYS, ARGV, EVALSHA)](https://www.youtube.com/watch?v=xACWjRZzjiU) · [Engineering With Tannika: Is Redis Lua scripting really atomic?](https://www.youtube.com/watch?v=N7x1HvfSuX8)

### 2.3 Token limits are post-paid

Requests per minute are easy: each request costs 1, known up front. **LLM tokens aren't known until the answer is finished.** Options:

1. Reserve `max_tokens` up front: wastes capacity (most answers are far shorter).
2. Estimate: wrong both ways.
3. **Post-paid** ✅: let a request start if the token bucket is **positive**, then **charge the actual tokens** when the response ends. A big answer can push the bucket into **debt** (negative); new requests wait until it refills above zero.

Our one Lua script supports both with two arguments: `required` (tokens needed to allow) and `cost` (tokens to remove). RPM: `required=1, cost=1`. TPM check: `required=1, cost=0`. TPM charge: `required=-∞, cost=actual`. The charge runs on `res 'close'`, so streams and disconnects are charged too (with M4's estimates).

### 2.4 Telling clients how to behave: 429, `Retry-After` and headers

- **429 Too Many Requests**: the standard status.
- **`Retry-After: <seconds>`**: computed exactly from the bucket (`(required − tokens) / rate`). Well-behaved clients sleep that long instead of hammering.
- **`X-RateLimit-Limit/Remaining-Requests/Tokens`** on every response, the same names OpenAI uses, so clients can slow down *before* hitting the wall.

### 2.5 Fail open vs fail closed

What if Redis is down?

| | Fail **open** (our default) | Fail **closed** |
|---|---|---|
| Behaviour | Serve without limits | Refuse with 503 |
| Protects | Availability: the product keeps working | Cost/abuse: never unlimited |
| Good when | Limits are a guard rail, outages are short | Limits protect money or security |

It's a business decision, so it's a config flag (`RATE_LIMIT_FAIL_OPEN`). The ioredis client is configured to fail fast (`enableOfflineQueue: false`), so a dead Redis costs ~0 ms, not a hang. Budgets (M6) will reason about this separately, since money is stricter.

📺 [Techdose Engineering: Fail-open vs fail-closed](https://www.youtube.com/watch?v=ITu4dLo3a68)

### 2.6 Failed-auth throttling, client IPs and `trust proxy`

Guessing a 256-bit key is hopeless, but scanners still hammer endpoints and every attempt costs a DB lookup. After `AUTH_FAIL_PER_MINUTE` wrong keys from one IP, that IP gets **429 `too_many_auth_failures` before we touch Mongo** (same token-bucket script, different key: `authfail:<ip>`; we *peek* before auth and *take* only on failure).

Which IP? Behind a proxy (Render, nginx, a load balancer) the TCP peer is **the proxy**. The real client is in `X-Forwarded-For: client, proxy1, …`. But anyone can *send* that header, so you must trust only as many hops as you really have: `app.set('trust proxy', N)` with `TRUST_PROXY=N`. Too low → every user looks like the proxy (one user's failures block everyone). Too high → attackers spoof their IP and dodge the throttle.

📺 [Sachin Shukla: X-Forwarded-For in a load balancer](https://www.youtube.com/watch?v=LDCHFozso2w) · [Tech with Moe: Understanding X-Forwarded-For](https://www.youtube.com/watch?v=h69w0kiGTAs)

### 2.7 Per-project limits with server defaults

`Project.limits.{requestsPerMinute, tokensPerMinute}`; `null` means "use `DEFAULT_RPM`/`DEFAULT_TPM`". `effectiveLimits()` resolves them, `authKey` puts them on `req.auth.limits`. Partial updates are turned into dotted paths (`limits.tokensPerMinute`) so changing one limit doesn't wipe the other. (That's a classic Mongo nested-update bug, and there's a test for it.)

## 3. Architecture

```mermaid
flowchart TB
  subgraph Gateway instance A
    AKa["authKey<br/>(peek authfail:ip)"] --> RLa[rateLimit]
  end
  subgraph Gateway instance B
    AKb[authKey] --> RLb[rateLimit]
  end
  RLa -->|"EVALSHA tokenBucket"| R[("Redis<br/>rl:req:&lt;project&gt;<br/>rl:tok:&lt;project&gt;<br/>rl:authfail:&lt;ip&gt;")]
  RLb -->|EVALSHA| R
  AKa --> R
  AKb --> R
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class RLa,RLb,R new
```

Pipeline for `/v1/chat`: `authKey → trackUsage → requireScope('chat') → rateLimit → validate → handler`; on `res 'close'`: charge actual tokens.

## 4. Request flows

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant R as Redis
  participant P as Provider
  C->>G: POST /v1/chat
  G->>R: tokenBucket(req:P, rpm, required 1, cost 1)
  R-->>G: allowed, remaining
  G->>R: tokenBucket(tok:P, tpm, required 1, cost 0)
  R-->>G: allowed (not in debt)
  G->>P: chat
  P-->>G: answer, usage = 1,500 tokens
  G-->>C: 200 + X-RateLimit-* headers
  G->>R: tokenBucket(tok:P, tpm, required -inf, cost 1500)
  Note over R: may go negative (debt)
  C->>G: next POST /v1/chat
  G->>R: check tok:P → tokens < 1
  G-->>C: 429 rate_limited {limit: tokens} + Retry-After
```

## 5. Code walkthrough (read in this order)

### ① `src/lib/lua/tokenBucket.lua`
`TIME` → `HMGET tokens ts` → lazy refill capped at capacity → allow if `tokens ≥ required` then subtract `cost`, else compute `retry_after_ms` → `HSET` → `PEXPIRE` to when it'd be full → return `{allowed, floor(tokens), retry_after_ms}`.

### ② `src/services/rateLimiter.js`
Loads the script, `defineCommand('tokenBucket')`. `check(projectId, {rpm, tpm})`, `charge(projectId, {tpm}, used)`, `take`/`peek` for generic buckets. Key prefix injectable (tests use `test:<random>:`).

### ③ `src/config/config.js`
`DEFAULT_RPM`, `DEFAULT_TPM`, `RATE_LIMIT_FAIL_OPEN` (strict `"true"/"false"` parsing, because `z.coerce.boolean("false")` is `true`!), `AUTH_FAIL_PER_MINUTE`, `TRUST_PROXY`.

### ④ `src/models/Project.js`, `projects.service.js`, `admin.schemas.js`
`limits` subdocument, `effectiveLimits`, `toDottedUpdate`, `.strict()` limit schema (typos like `rpm` → 400), `null` resets to default.

### ⑤ `src/middleware/rateLimit.js`
Check → headers → 429 with `Retry-After` and `details.limit` → on `close` charge actual tokens. Redis error → fail open (log) or 503.

### ⑥ `src/middleware/authKey.js`
`createAuthKey({ limiter, authFailPerMinute })`: peek `authfail:<ip>` → 429 if exhausted; on 401 take a token. Redis errors here never lock users out.

### ⑦ `src/app.js`, `src/routes/v1.routes.js`
`trust proxy`, limiter built from the injected `redis` (null → limits off), route chain order.

### ⑧ Tests (157 total)
`rateLimiter.test.js` (capacity, refill, **100-concurrent atomicity**, TTL, debt, per-project) and `ratelimit.http.test.js` (429 + headers, TPM debt end-to-end, isolation, fail open with a dead Redis, fail closed, auth throttling). Tests use real Redis with a random `test:` prefix and delete only their own keys.

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| Token bucket | Fixed/sliding window | Smooth rate, allows small bursts, tiny state, exact `Retry-After` |
| Lua in Redis | WATCH/MULTI transactions, Node-side locks | Atomic in one round-trip; no retries |
| Redis server clock | App server clocks | Instances' clocks drift |
| Limits per project | Per key | Budgets and ownership are per project; keys are just credentials |
| Post-paid tokens with debt | Reserve `max_tokens`, estimate | Accurate and doesn't waste capacity; small overshoot accepted |
| Fail open by default | Fail closed | Gateway availability matters more than a short unlimited window; configurable |
| IP throttling of failed auth only | Throttle all requests by IP | Legit traffic behind one NAT shouldn't be limited; only failures are suspicious |
| `express-rate-limit` package? | ✗ | Needed custom TPM debt semantics; ~60 lines of Lua is easy to own |

## 7. Failure cases

| Situation | Result |
|---|---|
| RPM exhausted | 429 `rate_limited` `{limit: "requests"}` + `Retry-After` |
| TPM in debt | 429 `rate_limited` `{limit: "tokens"}` + `Retry-After` |
| Redis down, fail open | 200, no `X-RateLimit-*` headers, warning logged |
| Redis down, fail closed | 503 `rate_limiter_unavailable` |
| Redis down during the post-response charge | Warning logged; that request's tokens not charged |
| 30 wrong keys from one IP in a minute | 429 `too_many_auth_failures` for that IP |
| Redis down during auth throttling | Throttling skipped; auth works normally |
| Wrong `TRUST_PROXY` | Too low: all users share the proxy's IP. Too high: spoofable IPs |
| Many idle projects | Buckets expire; Redis memory stays bounded |

## 8. Run it yourself

```bash
npm run dev
# give your project a tiny limit
curl -s -X PATCH localhost:3000/admin/projects/$PROJECT_ID -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H 'Content-Type: application/json' -d '{"limits":{"requestsPerMinute":3}}'

for i in 1 2 3 4 5; do
  curl -s -o /dev/null -D - localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
    -d '{"model":"mock-1","messages":[{"role":"user","content":"hi"}]}' | grep -iE "^HTTP|remaining-requests|retry-after"
done
# → 200, 200, 200, 429 (Retry-After: 20), 429

redis-cli KEYS 'rl:*'                 # see the buckets
redis-cli HGETALL rl:req:$PROJECT_ID  # tokens + ts
redis-cli PTTL rl:req:$PROJECT_ID     # self-expiring
```

Experiments:
1. Set `tokensPerMinute: 20` and send one long prompt. Look at `HGETALL rl:tok:<id>`: negative tokens = debt. How long is `Retry-After`?
2. Stop Redis (`docker compose stop redis`) and call chat. Then set `RATE_LIMIT_FAIL_OPEN=false` and try again.
3. Comment out the Lua and implement GET/SET in Node; run the 100-concurrent test. How many get through?
4. Send 31 requests with a wrong key. Then try your valid key. Why is it blocked, and why is that OK?
5. Set `TRUST_PROXY=1` and send `X-Forwarded-For: 1.2.3.4` with wrong keys. Whose bucket fills up? What does that tell you about running with `TRUST_PROXY=1` *without* a proxy?

## 9. Interview Q&A

**Q: Design a rate limiter for a multi-instance API.**
A: Shared state in Redis; token bucket per tenant (`{tokens, ts}`), refilled lazily, checked and updated in one Lua script for atomicity, using Redis' clock, with TTLs so idle buckets disappear. Return 429 with `Retry-After` and rate-limit headers. Decide fail-open vs fail-closed for Redis outages.

**Q: Why not fixed windows?**
A: Bursts at window boundaries can let through double the limit in a short span. Token bucket smooths it.

**Q: Why is GET-then-SET in Node wrong?**
A: It's a non-atomic read-modify-write; concurrent requests interleave and both pass. A Lua script (or an atomic primitive like `INCR`) makes the check-and-update a single step.

**Q: How do you rate-limit LLM tokens when you don't know the count up front?**
A: Post-paid: allow while the bucket isn't in debt, then charge the actual tokens after the response, letting the bucket go negative. Overshoot is bounded by one request's size.

**Q: Redis is down. What does your limiter do?**
A: Configurable. By default fail open (serve, log a warning) because availability matters more than a brief unlimited window; for strict cases fail closed with 503. The Redis client is configured to fail fast so either way there's no hang.

**Q: How do you get the client's IP behind a load balancer, safely?**
A: From `X-Forwarded-For`, trusting exactly as many proxy hops as you have (`trust proxy`). Trusting more lets clients spoof their IP.

**Q: How did you prove the limiter is race-free?**
A: A test fires 100 concurrent requests against a limit of 50 using real Redis and asserts exactly 50 are allowed.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| RPM / TPM | Requests / tokens per minute |
| Token bucket | Capacity + continuous refill; requests take tokens |
| Lazy refill | Compute refill when touched instead of with timers |
| Race condition | Outcome depends on timing of concurrent operations |
| Atomic | Happens as one indivisible step |
| Lua script / EVALSHA | Code run inside Redis atomically / called by its hash |
| Post-paid limit / debt | Charge after the fact; negative balance blocks new work |
| 429 / Retry-After | Too many requests / how long to wait |
| Fail open / closed | On dependency failure: allow / deny |
| X-Forwarded-For / trust proxy | Client IP chain set by proxies / how many hops to believe |

**Recap checklist:**
- [ ] I can draw the token bucket and compute `Retry-After` for 5/min with 0 tokens (12 s).
- [ ] I can explain the race with GET/SET and how Lua prevents it.
- [ ] I can explain post-paid TPM and debt.
- [ ] I can argue both sides of fail open vs fail closed.
- [ ] I know what `TRUST_PROXY` should be locally (0) and on Render (1).
