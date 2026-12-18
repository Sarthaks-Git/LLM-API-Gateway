# M7: Resilience (Groq, retries, circuit breaker, failover, chaos)

> **Milestone 7 of 10.** Providers fail: 503s, 429s, timeouts, whole regions going down. Up to M6, any provider error went straight to the client. M7 adds a **second real provider (Groq)** and puts a resilience layer in front of every call: **retries** with exponential backoff and jitter, a **circuit breaker** per provider, and **failover** to an equivalent model on another provider. A **chaos switch** lets you break providers on purpose to watch all of this work.

After reading this you should be able to:

- Explain why most LLM providers can be called through one **OpenAI-compatible** adapter.
- Decide which errors are worth **retrying**, which worth **failing over**, and which neither.
- Explain **exponential backoff**, **jitter** and the **thundering herd**.
- Draw the **circuit breaker** state machine and explain what it protects.
- Explain why streaming can fail over only **before the first byte**.
- Explain **chaos engineering** and why the switch is off by default.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M2 | Adapter contract, Gemini, `ProviderError` kinds (with a `retryable` flag "for M7") |
| M4 | Streaming; we wait for the first event before sending headers |
| M5–M6 | Rate limits and budgets |
| **M7** | **Groq via an OpenAI-compatible adapter; retries + backoff + jitter; per-provider circuit breakers; catalog failover chains; chaos switch; `/admin/providers/health`** |

## 2. Concepts

### 2.1 One adapter for many providers

OpenAI's Chat Completions API became the de-facto standard: Groq, Together, Fireworks, OpenRouter, vLLM and Ollama all accept `POST /chat/completions` with `Authorization: Bearer <key>` and the same `messages` format. So `openaiCompatible.js` is written once and configured with `{ name, baseUrl }`. Groq is one line in `providers/index.js`. Adding another compatible provider is one more line plus catalog entries.

Two Groq details are handled: status **498** ("capacity exceeded", which is temporary, so it maps to `unavailable`), and usage in streams arrives either in a final `usage` chunk (we ask for it with `stream_options.include_usage`) or in `x_groq.usage`.

### 2.2 Which errors deserve what

| Kind | Retry same provider? | Fail over? | Why |
|---|---|---|---|
| `timeout`, `unavailable`, `rate_limited` | ✅ | ✅ | Transient: may work in a moment or elsewhere |
| `auth` (our provider key is bad) | ❌ | ✅ | Retrying the same bad key is pointless; another provider may be fine |
| `not_configured` (no key) | ❌ | ✅ (skip) | Nothing to call |
| `bad_request` (prompt rejected) | ❌ | ❌ | The **request** is wrong; every provider will say the same |
| `circuit_open` | (skip) | ✅ | Provider known to be down right now |

Retrying non-transient errors only adds latency and cost. Failing over a bad request just multiplies the failure.

### 2.3 Exponential backoff + full jitter

```
delay(attempt) = random(0, min(cap, base × 2^attempt))      base 200 ms, cap 2 s
```

- **Exponential:** 200 → 400 → 800 ms… Gives a struggling provider room to recover instead of hammering it.
- **Jitter:** if 1,000 requests fail at the same instant and all wait exactly 400 ms, they all retry at the same instant. That spike is the **thundering herd**, and it knocks the provider over again. Picking a *random* point in the window spreads them out. "Full jitter" (random from 0 to the max) is the variant that most reduces total load.
- **Bounded:** `PROVIDER_RETRIES` (default 2) per candidate, and waiting is cancelled if the client disconnects.

📺 [Muhammad Daif: Understanding exponential backoff](https://www.youtube.com/watch?v=26-Lc18ORD8) · [Arpit Bhayani: Thundering herd, and how not to do API retries](https://www.youtube.com/watch?v=8sTuCPh3s0s)

### 2.4 Circuit breaker

Retries help with blips. During a real outage they make things worse: every request still waits through timeouts and retries, and the provider gets even more traffic. A circuit breaker remembers that "this provider is down" and **fails fast**.

```mermaid
stateDiagram-v2
  [*] --> Closed
  Closed --> Closed: success (reset count)
  Closed --> Open: N consecutive transient failures
  Open --> Open: requests skip the provider (fail fast)
  Open --> HalfOpen: cooldown elapsed
  HalfOpen --> Closed: the one trial request succeeds
  HalfOpen --> Open: the trial fails
```

Details that matter:
- **Only transient failures count.** A user's bad prompt says nothing about the provider's health.
- **One trial at a time in half-open.** Otherwise 1,000 waiting requests would all "test" a recovering provider at once.
- **The key check comes before the breaker,** so a missing key doesn't use up the half-open trial.
- **One breaker per provider, in memory, per instance.** Each gateway instance learns on its own, within a few requests. That's cheap and good enough; sharing state through Redis is a later option.

📺 [ByteMonk: Circuit breaker pattern](https://www.youtube.com/watch?v=dJI2saoM5_k) · [sudoCODE: Circuit breaker for beginners](https://www.youtube.com/watch?v=HRS9mIfiNn4) · [Gaurav Sen: Avoiding cascading failures](https://www.youtube.com/watch?v=xrizarXJgC8)

### 2.5 Failover chains live in the catalog

```js
'gemini-2.5-flash-lite': { provider: 'gemini', ..., fallbacks: ['llama-3.1-8b-instant', 'gpt-oss-20b'] },
'gpt-oss-20b':           { provider: 'groq',   ..., fallbacks: ['gemini-2.5-flash-lite'] },
'mock-1':                { provider: 'mock',   ..., fallbacks: ['mock-2'] },   // mock-2 → provider 'mock-backup'
```

Fallbacks are **explicit and curated** (similar quality and price on another provider), not "any model that's up". Fallbacks whose provider isn't wired are skipped. When a fallback answers, the response says so: `model: "llama-3.1-8b-instant"`, `provider: "groq"`, header `X-Gateway-Fallback-From: gemini-2.5-flash-lite`. Usage, cost and budget settle are recorded for the model that **actually ran** (`onResolved` updates `res.locals.model`).

> ⚠️ Budgets reserve for the requested model's price. If a fallback is more expensive, settle records the real (higher) cost: the same bounded overshoot as in M6.

### 2.6 Streaming: fail over only before the first byte

M4 already waits for the **first event** before sending headers. M7 builds on that: opening the stream and reading the first event happens *inside* the retry/failover loop. If Gemini fails before its first token, the client gets a 200 stream from Groq and never sees the failure. Once bytes are sent, the response is tied to one provider: a mid-stream failure becomes an SSE `error` event (M4), and the breaker records it.

### 2.7 Chaos engineering

You can't trust failover you've never seen work. Chaos engineering means **injecting failures on purpose** in a controlled way (Netflix's Chaos Monkey is the famous example). With `CHAOS_ENABLED=true`, every adapter is wrapped, and `PUT /admin/chaos/:provider {failRate, failKind, latencyMs}` makes it fail or slow down. In M9, k6 load tests use this to measure failover under load.

It's **off by default**. When off, the routes don't even exist (404) and the adapters aren't wrapped. In memory only; never enable it in production.

📺 [What is Chaos Monkey?](https://www.youtube.com/watch?v=hubE-wqGSzU)

## 3. Architecture

```mermaid
flowchart LR
  CS[chat.service<br/>withFailover] --> PR[providerRouter<br/>candidates + breakers]
  PR --> B1{{breaker: gemini}}
  PR --> B2{{breaker: groq}}
  PR --> B3{{breaker: mock / mock-backup}}
  CS --> RT[withRetry<br/>backoff + jitter]
  RT --> CH[chaos wrapper<br/>only if CHAOS_ENABLED]
  CH --> G[gemini adapter]
  CH --> Q[openaiCompatible adapter<br/>name: groq]
  CH --> M[mock adapters]
  AD["/admin/providers/health<br/>/admin/chaos"] --> PR
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class PR,B1,B2,B3,RT,CH,Q,AD new
```

## 4. Request flows

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant GE as Gemini
  participant GQ as Groq
  C->>G: POST /v1/chat (gemini-2.5-flash-lite)
  G->>G: breaker(gemini) closed → try
  G->>GE: generateContent
  GE-->>G: 503
  G->>G: wait random(0..200 ms)
  G->>GE: retry 1
  GE-->>G: 503
  G->>G: wait random(0..400 ms)
  G->>GE: retry 2
  GE-->>G: 503 → breaker(gemini).onFailure
  G->>G: next candidate: llama-3.1-8b-instant
  G->>GQ: chat/completions
  GQ-->>G: 200
  G-->>C: 200 model=llama-3.1-8b-instant, X-Gateway-Fallback-From
  Note over G: after 5 such requests, breaker(gemini) opens:<br/>later requests go straight to Groq for 30 s
```

## 5. Code walkthrough (read in this order)

### ① `src/providers/openaiCompatible.js`
`toOpenAIBody`, `fromOpenAIResponse`, `createOpenAICompatibleProvider({name, baseUrl, timeoutMs, fetchImpl})`. `chat()` mirrors Gemini's (timeout signal + caller signal). `stream()` has the same idle-timer and abort design as Gemini's, and reads `data: [DONE]`.

### ② `src/providers/resilience.js`
`backoffDelay` (pure, with an injectable `random`), `withRetry(fn, {retries, signal, onRetry})`, `createCircuitBreaker({failureThreshold, cooldownMs, now})` (injectable clock, so tests are instant).

### ③ `src/providers/catalog.js` + `errors.js`
`fallbacks` arrays; `mock-2` on provider `mock-backup`; new kind `circuit_open` (503 `provider_circuit_open`).

### ④ `src/providers/router.js`
`candidates(model)` (requested + wired fallbacks, de-duplicated), `breakerFor(provider)`, `health()`.

### ⑤ `src/services/chat.service.js`, `withFailover`
The loop from §2. `runChat` passes `adapter.chat`. `openChatStream` passes "open the stream + read the first event". Both return `{ model, requested }`, so routes can set `X-Gateway-Fallback-From`.

### ⑥ `src/providers/chaos.js` + `/admin/chaos`
`wrapAll(providers)` keeps the adapter contract. `set`, `clear`, `list`. Routes are registered only when `chaos` exists.

### ⑦ Tests (209 total)
`providers.openai.test.js` (request shape, error mapping incl. 498, streams with both usage formats). `resilience.test.js` (backoff bounds, jitter spread, retry rules, abort, all breaker transitions with a fake clock). `failover.test.js` (retry on the same provider; failover; no failover on `bad_request`; all fail → last error; **Gemini → Groq with real adapters and fake HTTP**; skip fallbacks without a key; streaming failover; breaker opens and skips; `provider_circuit_open`; health endpoint). `chaos.test.js`.

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| Generic OpenAI-compatible adapter | One adapter per provider | Many providers for the price of one |
| Full jitter | No jitter; equal jitter | Best at spreading synchronized retries |
| Retries per candidate (2) then failover | Retry forever; failover immediately | Blips are usually short; outages aren't |
| Breaker counts only transient failures | All failures | Client mistakes aren't provider outages |
| In-memory, per-instance breakers | Shared in Redis | Simple, no extra round trip; instances converge quickly |
| Curated fallbacks in the catalog | Any available model | Predictable quality and price |
| Streaming failover only before the first byte | Splice providers mid-stream | Can't un-send bytes; two models' text would be mixed |
| Chaos off by default, routes absent | Always on | No attack surface or accident in production |

## 7. Failure cases

| Situation | Result |
|---|---|
| One 503 blip | Retried after a random delay; client sees 200 |
| Provider down | Retries, then fail over; after N requests the breaker opens and traffic goes straight to the fallback |
| Provider down, no fallback | Last error (502/503/504); once open: 503 `provider_circuit_open` immediately |
| Bad prompt (400 upstream) | 400 immediately; no retry, no failover, breaker untouched |
| Our Groq key is wrong | No retry; fail over to the next candidate |
| Fallback provider has no key | Skipped |
| Client disconnects during backoff | Waiting is cancelled |
| Provider recovers | After the cooldown, one trial request; success closes the breaker |
| Stream fails before the first token | Transparent failover |
| Stream fails mid-way | SSE `error` event; breaker records the failure |

## 8. Run it yourself

```bash
# .env: CHAOS_ENABLED=true (dev only), then restart
curl -s -X PUT localhost:3000/admin/chaos/mock -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H 'Content-Type: application/json' -d '{"failRate":1}'

for i in 1 2 3 4 5 6; do
  curl -s -D - -o /dev/null localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
    -d '{"model":"mock-1","messages":[{"role":"user","content":"hi"}]}' | grep -iE "^HTTP|fallback"
done

curl -s localhost:3000/admin/providers/health -H "Authorization: Bearer $ADMIN_API_KEY"
# mock: state "open", retryInMs ...; mock-backup: closed

curl -s -X DELETE localhost:3000/admin/chaos -H "Authorization: Bearer $ADMIN_API_KEY"
```

Expected: every request returns 200 from `mock-2` with `X-Gateway-Fallback-From: mock-1`. The first ~5 are slower (retries), then they're fast (circuit open). Real output from my run:

```
req 1: HTTP/1.1 200 OK model="mock-2" X-Gateway-Fallback-From: mock-1
...
health: mock state "open", consecutiveFailures 5, retryInMs 28127
```

Experiments:
1. `{"failRate":0.3}`: how often do retries alone hide the failures?
2. `{"failRate":0,"latencyMs":40000}` with `PROVIDER_TIMEOUT_MS=2000`: what does a timeout look like?
3. Break both `mock` and `mock-backup`. What does the client get, and then after 5 requests?
4. Stream (`"stream":true`) with `mock` broken. Which model streams?
5. With real keys: set a wrong Gemini key and ask for `gemini-2.5-flash-lite`.

## 9. Interview Q&A

**Q: How do you make calls to unreliable third-party APIs robust?**
A: Timeouts on every call; classify errors; retry only transient ones with exponential backoff and jitter, with a small bound; a circuit breaker per dependency to fail fast during outages; failover to an equivalent alternative; and observability (breaker state, retry logs).

**Q: Why jitter?**
A: Without it, clients that failed together retry together, creating synchronized spikes (thundering herd). Randomizing the delay spreads the load.

**Q: Explain circuit breaker states.**
A: Closed (normal, counting failures), Open (fail fast for a cooldown), Half-open (allow one trial; success closes, failure re-opens).

**Q: What shouldn't you retry?**
A: Non-idempotent operations without idempotency keys, and errors caused by the request itself (400s, auth). Here, LLM chat calls are safe to repeat (they have no side effects), but we still only retry transient failures.

**Q: Why can't you fail over in the middle of a stream?**
A: The status (200) and part of the answer have already been sent. Another model would continue someone else's sentence. So we fail over only before the first byte, and after that we report an SSE error.

**Q: Are breakers per instance a problem?**
A: Each instance needs about N failures to open its own breaker. That's a little extra load on a failing provider, but no shared state and no Redis round trip on the hot path. Shared breakers can be added if the fleet is large.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| Transient error | Likely to succeed if tried again later or elsewhere |
| Exponential backoff | Waits that double per attempt |
| Jitter | Randomness added to waits |
| Thundering herd | Many clients acting at the same instant |
| Circuit breaker | Stops calling a failing dependency for a while |
| Half-open | Breaker state that allows one trial request |
| Failover | Switching to an alternative provider/model |
| Fallback chain | Ordered list of alternatives per model |
| Chaos engineering | Injecting failures on purpose to verify resilience |
| OpenAI-compatible | Speaks OpenAI's `/chat/completions` format |

**Recap checklist:**
- [ ] I can say which of the 7 error kinds are retried and which fail over, and why.
- [ ] I can compute the max wait for attempt 3 with base 200 ms and cap 2 s (min(2000, 1600) = 1600 ms, random below that).
- [ ] I can draw the breaker state machine and explain "one trial at a time".
- [ ] I can explain where the first-byte rule for streams comes from.
- [ ] I can demo failover with the chaos switch.
