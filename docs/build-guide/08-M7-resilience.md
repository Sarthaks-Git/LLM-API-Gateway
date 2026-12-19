# Chapter 8 · M7: Resilience (Groq, Retries, Circuit Breaker, Failover, Chaos)

> **Goal:** the gateway keeps answering when a provider misbehaves. We add a second real provider (**Groq**, via a reusable **OpenAI-compatible adapter**), **retries with exponential backoff and full jitter**, a **circuit breaker** per provider, **failover** to fallback models on other providers, and a **chaos switch** that injects failures on purpose so you can watch it all work.
>
> **Code at the end of this chapter = commit `27c9ea2`.** Concepts and videos: [`docs/milestones/M7-resilience.md`](../milestones/M7-resilience.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. Groq adapter](#2-a-second-provider-the-openai-compatible-adapter) · [3. Retries and breaker](#3-retries-and-the-circuit-breaker) · [4. Fallbacks and router](#4-fallbacks-and-the-provider-router) · [5. Failover loop](#5-the-failover-loop-in-chatservicejs) · [6. Chaos](#6-the-chaos-switch) · [7. Wiring](#7-wiring) · [8. Tests](#8-tests) · [9. Run it](#9-run-it-yourself) · [10. Commits](#10-commits)

---

## 1. What we are building and why

LLM providers fail **all the time**: 429 "overloaded", 503 during deploys, slow responses during peak hours, full outages a few times a year. If the gateway passes every failure straight to clients, it adds no value over calling the provider directly. Resilience is one of the main reasons a gateway exists.

Four patterns, each solving a different problem:

| Pattern | Problem it solves | Where |
|---|---|---|
| **Retry with backoff + jitter** | A single, brief failure (one dropped connection, one 503) | `resilience.js` `withRetry` |
| **Circuit breaker** | A provider that is **down**: stop wasting time and money calling it, fail fast | `resilience.js` `createCircuitBreaker` |
| **Failover** | Answer anyway, using a similar model on **another** provider | `catalog.js` `fallbacks` + `chat.service.js` `withFailover` |
| **Chaos injection** | How do you **test** the above without waiting for a real outage? | `chaos.js` |

```mermaid
flowchart TD
  S([request for gemini-2.5-flash-lite]) --> C1{gemini breaker<br/>allows?}
  C1 -->|no: open| F1[skip → next candidate]
  C1 -->|yes| A1[call Gemini]
  A1 -->|ok| OK([answer from Gemini])
  A1 -->|transient error| R1{retries left?}
  R1 -->|yes| W1[wait random 0..200·2^n ms] --> A1
  R1 -->|no| B1[breaker.onFailure] --> F1
  A1 -->|bad request| E400([400: don't fail over,<br/>the request is wrong])
  F1 --> C2{groq breaker allows?<br/>llama-3.1-8b-instant}
  C2 -->|yes| A2[call Groq, same retry logic]
  A2 -->|ok| OK2([answer from Groq<br/>X-Gateway-Fallback-From: gemini-2.5-flash-lite])
  A2 -->|fails| F2[next candidate... or the last error to the client]
```

### Which errors are worth retrying, or failing over?

| Kind | Retry same provider? | Fail over? | Why |
|---|---|---|---|
| `timeout`, `unavailable`, `rate_limited` | yes | yes | Transient: may succeed on a retry or elsewhere |
| `circuit_open` | (skipped) | yes | We already know this provider is down |
| `auth` (our provider key rejected) | no | **yes** | Retrying the same bad key is pointless, but **another provider** has a different key |
| `not_configured` | no | yes | No key for this provider; others may have one |
| `bad_request` | no | **no** | The **request** is the problem (e.g. prompt too long). Every provider would reject it, and retrying would cost money for nothing |

---

## 2. A second provider: the OpenAI-compatible adapter

Groq (and Together, Fireworks, OpenRouter, Mistral, vLLM, Ollama, LM Studio...) all implement **OpenAI's API format**. So instead of a `groq.js`, we write **one** `openaiCompatible.js` adapter configured with a `name` and `baseUrl`. Adding any of those providers later = one line in `providers/index.js`.

**`src/providers/openaiCompatible.js`**

```js
// Adapter for any provider that speaks the OpenAI Chat Completions API
// (Groq, and many others: Together, Fireworks, OpenRouter, vLLM, Ollama...).
//
//   POST {baseUrl}/chat/completions   Authorization: Bearer <key>
//
// Because our own API is OpenAI-shaped, this adapter is mostly pass-through:
// the work is in error mapping, timeouts and reading the stream.
import { ProviderError, kindFromStatus } from './errors.js';
import { parseSSE } from '../lib/sse.js';

const FINISH = { stop: 'stop', length: 'length', content_filter: 'content_filter' };

export function toOpenAIBody({ model, messages, maxTokens, temperature }, { stream = false } = {}) {
  const body = { model, messages: messages.map(({ role, content }) => ({ role, content })) };
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  if (temperature !== undefined) body.temperature = temperature;
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true }; // ask for a final usage chunk
  }
  return body;
}

function usageOf(u) {
  return { promptTokens: u?.prompt_tokens ?? 0, completionTokens: u?.completion_tokens ?? 0 };
}

export function fromOpenAIResponse(json, provider) {
  const choice = json?.choices?.[0];
  if (!choice) throw new ProviderError('unavailable', `${provider} returned no choices`, { provider });
  return {
    content: choice.message?.content ?? '',
    finishReason: FINISH[choice.finish_reason] ?? 'other',
    usage: usageOf(json.usage),
  };
}

/**
 * @param {object} opts
 * @param {string} opts.name       provider name, e.g. 'groq'
 * @param {string} opts.baseUrl    e.g. https://api.groq.com/openai/v1
 * @param {number} opts.timeoutMs
 * @param {typeof fetch} [opts.fetchImpl]
 */
export function createOpenAICompatibleProvider({ name, baseUrl, timeoutMs, fetchImpl = fetch }) {
  const err = (kind, message, extra) => new ProviderError(kind, message, { provider: name, ...extra });

  async function httpError(res) {
    const text = await res.text().catch(() => '');
    // Groq uses 498 for "capacity exceeded": a temporary condition.
    const kind = res.status === 498 ? 'unavailable' : kindFromStatus(res.status);
    return err(kind, `${name} HTTP ${res.status}: ${text.slice(0, 200)}`, { upstreamStatus: res.status });
  }

  function post(apiKey, body, signal) {
    return fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
  }

  return {
    name,
    needsApiKey: true,

    async chat(request, { apiKey, signal } = {}) {
      if (!apiKey) throw err('not_configured', `No ${name} API key`);
      const timeout = AbortSignal.timeout(timeoutMs);
      let res;
      try {
        res = await post(apiKey, toOpenAIBody(request), signal ? AbortSignal.any([signal, timeout]) : timeout);
      } catch (e) {
        throw err(timeout.aborted ? 'timeout' : 'unavailable', `${name} request failed: ${e?.name}`);
      }
      if (!res.ok) throw await httpError(res);
      let json;
      try {
        json = await res.json();
      } catch {
        throw err('unavailable', `${name} returned invalid JSON`);
      }
      return fromOpenAIResponse(json, name);
    },

    // Same idle-timeout design as the Gemini adapter (see gemini.js).
    async *stream(request, { apiKey, signal } = {}) {
      if (!apiKey) throw err('not_configured', `No ${name} API key`);
      const controller = new AbortController();
      let timedOut = false;
      let timer;
      const resetIdleTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      };
      const onCallerAbort = () => controller.abort();
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      const fail = (e) => (e instanceof ProviderError ? e : err(timedOut ? 'timeout' : 'unavailable', `${name} stream failed: ${e?.name}`));

      resetIdleTimer();
      try {
        let res;
        try {
          res = await post(apiKey, toOpenAIBody(request, { stream: true }), controller.signal);
        } catch (e) {
          throw fail(e);
        }
        if (!res.ok) throw await httpError(res);

        let finishReason = null;
        let usage = { promptTokens: 0, completionTokens: 0 };
        try {
          for await (const { data } of parseSSE(res.body)) {
            resetIdleTimer();
            if (data === '[DONE]') break;
            let json;
            try {
              json = JSON.parse(data);
            } catch {
              throw err('unavailable', `${name} sent an invalid stream chunk`);
            }
            // Usage arrives in a final chunk (`usage`), or in Groq's `x_groq.usage`.
            const u = json.usage ?? json.x_groq?.usage;
            if (u) usage = usageOf(u);
            const choice = json.choices?.[0];
            if (choice?.finish_reason) finishReason = FINISH[choice.finish_reason] ?? 'other';
            const text = choice?.delta?.content;
            if (text) yield { type: 'delta', content: text };
          }
        } catch (e) {
          throw fail(e);
        }
        yield { type: 'done', finishReason: finishReason ?? 'stop', usage };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onCallerAbort);
        controller.abort();
      }
    },
  };
}

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
```

Most of it mirrors `gemini.js` (read Chapter 3 section 4.4 and Chapter 5 section 3.2 first). The differences:

- `toOpenAIBody(...)`: almost pass-through, because our API **is** OpenAI-shaped. `messages.map(({ role, content }) => ({ role, content }))` copies only the two known fields (never forward unknown data upstream).
  - For streams: `stream: true` and **`stream_options: { include_usage: true }`**: by default OpenAI-style streams **don't report token usage** at all. This asks for a final chunk with usage; without it our cost tracking would be blind for streams.
- `fromOpenAIResponse(json, provider)`: `choices[0].message.content`, `finish_reason`, and `usage.prompt_tokens`/`completion_tokens`.
- `createOpenAICompatibleProvider({ name, baseUrl, timeoutMs, fetchImpl })`: the factory.
  - `err(kind, message, extra)`: a tiny helper so every error carries `provider: name`.
  - `httpError(res)`: **Groq returns `498`** for "capacity exceeded", a non-standard status. `kindFromStatus(498)` would say `bad_request` (a 4xx): wrong, since it's temporary. So 498 is mapped to `unavailable` explicitly. This is exactly why adapters own their error mapping.
  - `post(apiKey, body, signal)`: `Authorization: Bearer <key>` (OpenAI's style; Gemini used `x-goog-api-key`).
- `chat()`: the same timeout pattern as Gemini (`AbortSignal.timeout` + `AbortSignal.any`).
- `stream()`: the same idle-timeout design. Differences while reading:
  - `if (data === '[DONE]') break`: OpenAI streams end with a literal `[DONE]` (we send the same to our clients).
  - Usage arrives either in `json.usage` (standard, with `include_usage`) or `json.x_groq.usage` (Groq's own field). We accept both.
  - Text is in `choices[0].delta.content`.
- `GROQ_BASE_URL = 'https://api.groq.com/openai/v1'`.

Register it, plus a second mock:

**`src/providers/index.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -5,9 +5,12 @@ import config from '../config/config.js';
 import { createMockProvider } from './mock.js';
 import { createGeminiProvider } from './gemini.js';
+import { createOpenAICompatibleProvider, GROQ_BASE_URL } from './openaiCompatible.js';
 
 export function createProviders({ timeoutMs = config.PROVIDER_TIMEOUT_MS } = {}) {
   return {
     mock: createMockProvider(),
+    'mock-backup': createMockProvider({ name: 'mock-backup' }),
     gemini: createGeminiProvider({ timeoutMs }),
+    groq: createOpenAICompatibleProvider({ name: 'groq', baseUrl: GROQ_BASE_URL, timeoutMs }),
   };
 }
```

**`src/providers/mock.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -36,5 +36,5 @@ function sleep(ms, signal) {
  * @param {number} [opts.failAfterChunks]  stream: throw 'unavailable' after this many chunks (mid-stream failure)
  */
-export function createMockProvider({ latencyMs = 0, failWith, chunkDelayMs = 0, failAfterChunks } = {}) {
+export function createMockProvider({ name = 'mock', latencyMs = 0, failWith, chunkDelayMs = 0, failAfterChunks } = {}) {
   function reply(messages, maxTokens) {
     const lastUser = [...messages].reverse().find((m) => m.role === 'user');
@@ -54,15 +54,15 @@ export function createMockProvider({ latencyMs = 0, failWith, chunkDelayMs = 0,
       await sleep(ms, signal);
     } catch {
-      throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
+      throw new ProviderError('timeout', 'mock aborted', { provider: name });
     }
   }
 
   return {
-    name: 'mock',
+    name,
     needsApiKey: false,
 
     async chat({ messages, maxTokens }, { signal } = {}) {
       if (latencyMs) await wait(latencyMs, signal);
-      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });
+      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: name });
       return reply(messages, maxTokens);
     },
@@ -71,13 +71,13 @@ export function createMockProvider({ latencyMs = 0, failWith, chunkDelayMs = 0,
     async *stream({ messages, maxTokens }, { signal } = {}) {
       if (latencyMs) await wait(latencyMs, signal);
-      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });
+      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: name });
       const { content, finishReason, usage } = reply(messages, maxTokens);
       const pieces = content.match(/\S+\s*/g) ?? [];
       for (let i = 0; i < pieces.length; i++) {
         if (failAfterChunks !== undefined && i === failAfterChunks) {
-          throw new ProviderError('unavailable', 'mock mid-stream failure', { provider: 'mock' });
+          throw new ProviderError('unavailable', 'mock mid-stream failure', { provider: name });
         }
         if (chunkDelayMs) await wait(chunkDelayMs, signal);
-        if (signal?.aborted) throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
+        if (signal?.aborted) throw new ProviderError('timeout', 'mock aborted', { provider: name });
         yield { type: 'delta', content: pieces[i] };
       }
```

- The mock gets a `name` option, so we can run **two independent mock providers** (`mock` and `mock-backup`). That makes failover demonstrable **for free**, with no real keys.

---

## 3. Retries and the circuit breaker

**`src/providers/resilience.js`**

```js
// Resilience building blocks: retries with backoff + jitter, and a circuit breaker.

/**
 * "Full jitter" exponential backoff:  delay = random(0, min(cap, base × 2^attempt))
 *
 * Exponential: each retry waits longer, giving a struggling provider room to recover.
 * Jitter: randomness spreads retries out. Without it, 1,000 clients that failed
 * at the same moment all retry at the same moment (a "thundering herd") and
 * knock the provider over again.
 */
export function backoffDelay(attempt, { baseMs = 200, capMs = 2000, random = Math.random } = {}) {
  return Math.floor(random() * Math.min(capMs, baseMs * 2 ** attempt));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

/**
 * Run fn(); on a RETRYABLE error, wait (backoff + jitter) and try again.
 * Non-retryable errors (bad request, bad key) are thrown immediately:
 * repeating the same mistake can't succeed.
 */
export async function withRetry(fn, { retries = 2, baseMs, capMs, signal, onRetry } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (!err?.retryable || attempt >= retries || signal?.aborted) throw err;
      const delay = backoffDelay(attempt, { baseMs, capMs });
      onRetry?.(err, attempt + 1, delay);
      await sleep(delay, signal);
    }
  }
}

/**
 * Circuit breaker for one provider.
 *
 *   CLOSED     normal; count consecutive failures
 *     │ failureThreshold failures in a row
 *     ▼
 *   OPEN       fail FAST without calling the provider (saves time, money and
 *     │        the provider's capacity) for cooldownMs
 *     ▼
 *   HALF_OPEN  let ONE trial request through:
 *                success → CLOSED, failure → OPEN again
 *
 * Only transient failures (retryable kinds) count: a bad prompt says nothing
 * about the provider's health.
 */
export function createCircuitBreaker({ failureThreshold = 5, cooldownMs = 30_000, now = Date.now } = {}) {
  let state = 'closed';
  let failures = 0;
  let openedAt = 0;
  let trialInFlight = false;

  return {
    /** May we call the provider right now? */
    canRequest() {
      if (state === 'open' && now() - openedAt >= cooldownMs) {
        state = 'half_open';
        trialInFlight = false;
      }
      if (state === 'closed') return true;
      if (state === 'half_open' && !trialInFlight) {
        trialInFlight = true; // exactly one trial at a time
        return true;
      }
      return false;
    },
    onSuccess() {
      state = 'closed';
      failures = 0;
      trialInFlight = false;
    },
    onFailure(err) {
      if (!err?.retryable) {
        if (state === 'half_open') trialInFlight = false; // not a health signal; allow another trial
        return;
      }
      failures++;
      if (state === 'half_open' || failures >= failureThreshold) {
        state = 'open';
        openedAt = now();
        trialInFlight = false;
      }
    },
    snapshot() {
      // Report "open" → "half_open" transition lazily, as canRequest() would.
      const s = state === 'open' && now() - openedAt >= cooldownMs ? 'half_open' : state;
      return { state: s, consecutiveFailures: failures, ...(s === 'open' && { retryInMs: cooldownMs - (now() - openedAt) }) };
    },
  };
}
```

### `backoffDelay(attempt, ...)`: exponential backoff with full jitter

- **Exponential:** wait longer after each failure: up to 200 ms, then 400, 800, 1600 (`baseMs × 2^attempt`), capped at `capMs` (2 s). A struggling provider gets more breathing room each time.
- **Jitter:** `random() × that`. Why randomness? Picture Gemini hiccuping for one second: 1,000 requests fail **at the same moment**. Without jitter, all 1,000 retry **at the same moment** 200 ms later, overload it again, fail again, retry together again... the **thundering herd**. With "full jitter", the retries spread evenly over the whole window. (AWS's architecture blog analysed several jitter variants; "full jitter" performed best. Search "exponential backoff and jitter AWS".)
- `random = Math.random` is injectable so tests can make it deterministic.

### `withRetry(fn, { retries, baseMs, capMs, signal, onRetry })`

- `for (let attempt = 0; ; attempt++)`: loop until success or a throw.
- `return await fn(attempt)`: success ends the loop.
- On error, **rethrow immediately** if: the error isn't retryable (`!err?.retryable`), we're out of retries, or the caller aborted (the client left: stop working for nobody).
- Otherwise: compute the delay, call `onRetry` (for logging), sleep (abortable), loop.
- With `retries = 2`: up to **3 attempts** per provider.

### `createCircuitBreaker(...)`: stop calling a provider that is down

Without a breaker, when Gemini is fully down every request still tries it 3 times with backoff (~1–2 s wasted), then fails over. With a breaker, after a few failures we **stop trying** for a while and go straight to the fallback: instant.

The name comes from electrical circuit breakers: when something's wrong, the circuit "opens" and no current flows.

```mermaid
stateDiagram-v2
  [*] --> closed
  closed --> open: failureThreshold transient failures in a row
  open --> half_open: cooldownMs passed
  half_open --> closed: the one trial request succeeds
  half_open --> open: the trial fails
  closed --> closed: success resets the count
```

- State: `state`, `failures` (consecutive), `openedAt`, `trialInFlight`.
- `now = Date.now` injectable: tests jump forward in time without waiting 30 s.
- `canRequest()`:
  - `open` and the cooldown has passed → switch to `half_open`. (**Lazy** transition: no timer needed; we check when asked.)
  - `closed` → yes.
  - `half_open` and no trial yet → mark `trialInFlight` and say yes: **exactly one** request tests the water. All others are still refused until it reports back. (Without this, the moment cooldown ends, 500 queued requests would all hit the recovering provider.)
  - otherwise no.
- `onSuccess()`: back to `closed`, count reset.
- `onFailure(err)`:
  - **Non-retryable errors don't count**: a bad prompt isn't a sign of provider trouble. (If it was the half-open trial, free the trial slot so another request can try.)
  - Count it. Open if the half-open trial failed, or the threshold is reached.
- `snapshot()`: the state for `/admin/providers/health` and the dashboard, including how long until a retry (`retryInMs`).

**Note:** breaker state is **in memory, per instance**. With 3 instances, each learns on its own that Gemini is down (after 5 failures each). That's usually fine and avoids a Redis round-trip per call. A shared breaker in Redis is possible, but then Redis becomes part of every provider call.

**Alternatives:** the `opossum` library (a full-featured breaker for Node), `cockatiel` (retry + breaker + bulkhead policies). Writing ~60 lines ourselves makes the state machine explainable in an interview.

---

## 4. Fallbacks and the provider router

**`src/providers/catalog.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -10,17 +10,40 @@
 // re-check before relying on cost numbers. Prices marked `estimated` were not
 // published (Groq lists them as "contact sales").
+//
+// `fallbacks` (M7): models on OTHER providers, of similar quality and price,
+// to try when this model's provider is failing. Order = preference.
 export const MODELS = {
   // Free, offline, deterministic. Used in tests, demos and load tests.
-  'mock-1': { provider: 'mock', upstream: 'mock-1', price: { input: 0, output: 0 } },
+  'mock-1': { provider: 'mock', upstream: 'mock-1', price: { input: 0, output: 0 }, fallbacks: ['mock-2'] },
+  // A second, independent mock "provider", so failover can be demoed for free.
+  'mock-2': { provider: 'mock-backup', upstream: 'mock-2', price: { input: 0, output: 0 } },
 
   // Google Gemini (all have a free tier in AI Studio)
-  'gemini-2.5-flash-lite': { provider: 'gemini', upstream: 'gemini-2.5-flash-lite', price: { input: 0.1, output: 0.4 } },
-  'gemini-3.1-flash-lite': { provider: 'gemini', upstream: 'gemini-3.1-flash-lite', price: { input: 0.25, output: 1.5 } },
-  'gemini-3-flash-preview': { provider: 'gemini', upstream: 'gemini-3-flash-preview', price: { input: 0.5, output: 3.0 } },
+  'gemini-2.5-flash-lite': {
+    provider: 'gemini', upstream: 'gemini-2.5-flash-lite', price: { input: 0.1, output: 0.4 },
+    fallbacks: ['llama-3.1-8b-instant', 'gpt-oss-20b'],
+  },
+  'gemini-3.1-flash-lite': {
+    provider: 'gemini', upstream: 'gemini-3.1-flash-lite', price: { input: 0.25, output: 1.5 },
+    fallbacks: ['gpt-oss-20b'],
+  },
+  'gemini-3-flash-preview': {
+    provider: 'gemini', upstream: 'gemini-3-flash-preview', price: { input: 0.5, output: 3.0 },
+    fallbacks: ['gpt-oss-120b'],
+  },
 
-  // Groq (OpenAI-compatible API), added in M7
-  'gpt-oss-20b': { provider: 'groq', upstream: 'openai/gpt-oss-20b', price: { input: 0.17, output: 0.36 } },
-  'gpt-oss-120b': { provider: 'groq', upstream: 'openai/gpt-oss-120b', price: { input: 0.33, output: 0.71 } },
-  'llama-3.1-8b-instant': { provider: 'groq', upstream: 'llama-3.1-8b-instant', price: { input: 0.05, output: 0.08, estimated: true } },
+  // Groq (OpenAI-compatible API)
+  'gpt-oss-20b': {
+    provider: 'groq', upstream: 'openai/gpt-oss-20b', price: { input: 0.17, output: 0.36 },
+    fallbacks: ['gemini-2.5-flash-lite'],
+  },
+  'gpt-oss-120b': {
+    provider: 'groq', upstream: 'openai/gpt-oss-120b', price: { input: 0.33, output: 0.71 },
+    fallbacks: ['gemini-3-flash-preview'],
+  },
+  'llama-3.1-8b-instant': {
+    provider: 'groq', upstream: 'llama-3.1-8b-instant', price: { input: 0.05, output: 0.08, estimated: true },
+    fallbacks: ['gemini-2.5-flash-lite'],
+  },
 };
 
```

- `fallbacks`: an ordered list of models on **other providers** with similar quality and price. `gemini-2.5-flash-lite` (cheap, fast) falls back to `llama-3.1-8b-instant`, then `gpt-oss-20b` (both cheap, fast, on Groq). Groq models fall back to Gemini.
- `mock-1` falls back to `mock-2` on the separate `mock-backup` provider, for free demos.
- Fallbacks pointing to a **different provider** matter: falling back to another Gemini model doesn't help when Gemini itself is down.

**`src/providers/errors.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -15,9 +15,10 @@ import { AppError } from '../lib/errors.js';
  *   bad_request     the provider rejected the request itself (e.g. prompt too long)
  *   not_configured  we have no API key for this provider
+ *   circuit_open    our circuit breaker is skipping this provider (M7)
  */
-export const PROVIDER_ERROR_KINDS = ['auth', 'rate_limited', 'timeout', 'unavailable', 'bad_request', 'not_configured'];
+export const PROVIDER_ERROR_KINDS = ['auth', 'rate_limited', 'timeout', 'unavailable', 'bad_request', 'not_configured', 'circuit_open'];
 
 // Which kinds are worth retrying or failing over to another provider (used in M7).
-const RETRYABLE = new Set(['rate_limited', 'timeout', 'unavailable']);
+const RETRYABLE = new Set(['rate_limited', 'timeout', 'unavailable', 'circuit_open']);
 
 export class ProviderError extends Error {
@@ -42,4 +43,5 @@ const TO_HTTP = {
   bad_request: [400, 'provider_rejected_request', 'The provider rejected the request'],
   not_configured: [503, 'provider_not_configured', 'No API key is configured for this provider'],
+  circuit_open: [503, 'provider_circuit_open', 'The provider is temporarily disabled after repeated failures'],
 };
 
```

- A new kind, `circuit_open`: retryable (so it triggers failover) and mapped to `503 provider_circuit_open` if no candidate is left.

**`src/providers/router.js`**

```js
// The provider router: for a requested model, decide WHICH models/providers to
// try, in what order, and keep one circuit breaker per provider.
//
//   candidates("gemini-2.5-flash-lite")
//     → [gemini-2.5-flash-lite, llama-3.1-8b-instant, gpt-oss-20b]
//        (the requested model first, then its catalog fallbacks that are wired up)
import { getModel } from './catalog.js';
import { createCircuitBreaker } from './resilience.js';

/**
 * @param {object} opts
 * @param {Record<string, object>} opts.providers   provider name → adapter
 * @param {number} [opts.retries]                    retries per candidate before failing over
 * @param {number} [opts.retryBaseMs]
 * @param {number} [opts.failureThreshold]
 * @param {number} [opts.cooldownMs]
 */
export function createProviderRouter({ providers, retries = 2, retryBaseMs = 200, failureThreshold = 5, cooldownMs = 30_000 }) {
  const breakers = new Map();

  function breakerFor(provider) {
    if (!breakers.has(provider)) breakers.set(provider, createCircuitBreaker({ failureThreshold, cooldownMs }));
    return breakers.get(provider);
  }

  return {
    providers,
    retries,
    retryBaseMs,
    breakerFor,

    /** The requested model followed by its wired-up fallbacks (no duplicates). */
    candidates(model) {
      const out = [model];
      for (const id of model.fallbacks ?? []) {
        const m = getModel(id);
        if (m && providers[m.provider] && !out.some((x) => x.id === m.id)) out.push(m);
      }
      return out;
    },

    /** Circuit state of every wired provider (for /admin/providers/health). */
    health() {
      return Object.keys(providers).map((name) => ({ provider: name, ...breakerFor(name).snapshot() }));
    },
  };
}
```

- `createProviderRouter({ providers, retries, retryBaseMs, failureThreshold, cooldownMs })`: bundles the adapters with resilience settings and the breakers. This one object replaces the plain `providers` registry everywhere.
- `breakers = new Map()` and `breakerFor(provider)`: one breaker per **provider** (not per model: if Gemini's API is down, all Gemini models are down), created lazily.
- `candidates(model)`: the requested model, then each fallback that exists in the catalog **and** has a registered adapter, without duplicates.
- `health()`: snapshots of every provider's breaker.

---

## 5. The failover loop in `chat.service.js`

**`src/services/chat.service.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -7,4 +7,5 @@ import { getModel } from '../providers/catalog.js';
 import { ProviderError, toAppError } from '../providers/errors.js';
 import { resolveProviderKey } from './providerKeys.service.js';
+import { withRetry } from '../providers/resilience.js';
 
 /** Find the catalog entry and adapter for a model id, or throw a 400. */
@@ -49,16 +50,68 @@ export function translateProviderError(err, requestId) {
 }
 
-export async function runChat({ providers, body, signal, requestId, onResolved }) {
-  const { model, adapter } = resolveModel(providers, body.model);
-  onResolved?.(model); // lets the caller record model/provider even if the call fails
-  const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;
+/**
+ * The resilience loop shared by chat and streaming (M7):
+ *
+ *   for each candidate model (requested model, then its fallbacks):
+ *     skip it if its provider's circuit breaker is open, or it has no key
+ *     try `attempt(adapter, model, apiKey)`, retrying transient errors with backoff + jitter
+ *     success → record it on the breaker and return
+ *     failure → record it; fail over to the next candidate if the error is transient
+ *               (or the provider is misconfigured), stop if the REQUEST is bad
+ *
+ * Throws the last provider error, translated for the client.
+ */
+async function withFailover({ router, modelId, signal, requestId, onResolved, attempt }) {
+  const { model: requested } = resolveModel(router.providers, modelId);
+  let lastErr;
 
-  const started = performance.now();
-  try {
-    const result = await adapter.chat(toProviderRequest(model, body), { apiKey, signal });
-    return { result, model, latencyMs: Math.round(performance.now() - started) };
-  } catch (err) {
-    throw translateProviderError(err, requestId); // a non-provider error is a bug → 500
+  for (const model of router.candidates(requested)) {
+    const adapter = router.providers[model.provider];
+    const breaker = router.breakerFor(model.provider);
+    onResolved?.(model, requested);
+
+    const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;
+    if (adapter.needsApiKey && !apiKey) {
+      lastErr = new ProviderError('not_configured', `No key for ${model.provider}`, { provider: model.provider });
+      continue; // check the key BEFORE asking the breaker, so no half-open trial is wasted
+    }
+    if (!breaker.canRequest()) {
+      lastErr = new ProviderError('circuit_open', `Circuit open for ${model.provider}`, { provider: model.provider });
+      continue;
+    }
+
+    try {
+      const value = await withRetry(() => attempt(adapter, model, apiKey), {
+        retries: router.retries,
+        baseMs: router.retryBaseMs,
+        signal,
+        onRetry: (err, n, delayMs) =>
+          logger.info('retrying provider', { requestId, provider: model.provider, kind: err.kind, attempt: n, delayMs }),
+      });
+      breaker.onSuccess();
+      return { value, model, requested };
+    } catch (err) {
+      if (!(err instanceof ProviderError)) throw err; // a bug: let the error handler 500 it
+      breaker.onFailure(err);
+      logProviderError(err, requestId);
+      lastErr = err;
+      const failoverWorthy = err.retryable || err.kind === 'auth';
+      if (!failoverWorthy || signal?.aborted) break;
+    }
   }
+  throw toAppError(lastErr);
+}
+
+export async function runChat({ router, body, signal, requestId, onResolved }) {
+  const started = performance.now();
+  const { value: result, model, requested } = await withFailover({
+    router,
+    modelId: body.model,
+    signal,
+    requestId,
+    onResolved,
+    attempt: (adapter, model, apiKey) => adapter.chat(toProviderRequest(model, body), { apiKey, signal }),
+  });
+  return { result, model, requested, latencyMs: Math.round(performance.now() - started) };
 }
 
@@ -67,23 +120,25 @@ export async function runChat({ providers, body, signal, requestId, onResolved }
  *
  * Why wait? Until we send the first byte, we can still answer with a normal
- * HTTP error status (401/429/503/504...). Once SSE headers are sent the status
- * is locked at 200 and errors can only be reported inside the stream. Waiting
- * for the first event means most failures (bad key, rate limit, provider down)
- * still get a proper status code.
+ * HTTP error status (401/429/503/504...) and we can still FAIL OVER to another
+ * provider. Once SSE headers are sent, the status is locked at 200 and the
+ * answer is tied to one provider.
  */
-export async function openChatStream({ providers, body, signal, requestId, onResolved }) {
-  const { model, adapter } = resolveModel(providers, body.model);
-  onResolved?.(model);
-  if (typeof adapter.stream !== 'function') {
-    throw new AppError(400, 'streaming_not_supported', `Model "${model.id}" does not support streaming`);
-  }
-  const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;
-  const iterator = adapter.stream(toProviderRequest(model, body), { apiKey, signal })[Symbol.asyncIterator]();
-  try {
-    const first = await iterator.next();
-    return { model, iterator, first };
-  } catch (err) {
-    throw translateProviderError(err, requestId);
-  }
+export async function openChatStream({ router, body, signal, requestId, onResolved }) {
+  const { value, model, requested } = await withFailover({
+    router,
+    modelId: body.model,
+    signal,
+    requestId,
+    onResolved,
+    attempt: async (adapter, model, apiKey) => {
+      if (typeof adapter.stream !== 'function') {
+        throw new ProviderError('bad_request', `${model.provider} cannot stream`, { provider: model.provider });
+      }
+      const iterator = adapter.stream(toProviderRequest(model, body), { apiKey, signal })[Symbol.asyncIterator]();
+      const first = await iterator.next(); // throws → retry / fail over
+      return { iterator, first };
+    },
+  });
+  return { model, requested, ...value };
 }
 
```

**`withFailover({ router, modelId, signal, requestId, onResolved, attempt })`**: the heart of the chapter, shared by normal chat and streaming. The `attempt` parameter is a **function** that does the actual call, so the same loop works for both (passing behaviour as a parameter: the **strategy** idea).

- `resolveModel(...)` → `requested`: unknown models still get their 400 immediately.
- `for (const model of router.candidates(requested))`:
  - `onResolved?.(model, requested)`: the route records which model is being tried (for usage logs and the fallback header).
  - **Key check before the breaker:** no key → `not_configured`, `continue` to the next candidate. The comment explains the order: if we asked the breaker first while it was half-open, we'd use up its single trial slot on a request that can't even run.
  - `if (!breaker.canRequest())` → `circuit_open`, `continue`.
  - `withRetry(() => attempt(adapter, model, apiKey), {...})`: retries on the **same** provider; `onRetry` logs each one.
  - Success → `breaker.onSuccess()` and return `{ value, model, requested }`.
  - Failure: not a `ProviderError` → a bug, rethrow (500). Otherwise tell the breaker, log, remember it as `lastErr`.
  - `const failoverWorthy = err.retryable || err.kind === 'auth'`: see the table in section 1. `bad_request` → `break` (stop, don't try others). Also stop if the client is gone.
- Out of candidates → `throw toAppError(lastErr)`: the client gets the **last** error.

**`runChat`** now just calls `withFailover` with an `attempt` that calls `adapter.chat(...)`, and returns `requested` too (for the header).

**`openChatStream`**: the `attempt` function opens the stream **and waits for the first event**. If that first `iterator.next()` throws, it's a normal failure: retried, then failed over. This is the second payoff of "wait for the first event" from Chapter 5: **streams can fail over too**, as long as nothing has been sent yet. Once the first byte is out, the answer is tied to one provider (mid-stream failover would mean mixing two models' half-answers).

The routes adapt:

**`src/routes/v1.routes.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -27,5 +27,6 @@ function clientGoneSignal(res) {
 }
 
-export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions, budgets = null, budgetOptions = {} }) {
+export function v1Router({ router: providerRouter, usageRecorder, limiter, rateLimitOptions, budgets = null, budgetOptions = {} }) {
+  const { providers } = providerRouter;
   const router = Router();
   router.use(createAuthKey({ limiter, authFailPerMinute: rateLimitOptions.authFailPerMinute }));
@@ -67,8 +68,8 @@ export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions,
       const body = req.valid.body;
       const signal = clientGoneSignal(res);
-      if (body.stream) return handleChatStream(req, res, { providers, body, signal });
+      if (body.stream) return handleChatStream(req, res, { router: providerRouter, body, signal });
 
       const out = await runChat({
-        providers,
+        router: providerRouter,
         body,
         signal,
@@ -81,4 +82,5 @@ export function v1Router({ providers, usageRecorder, limiter, rateLimitOptions,
       res.locals.usage = out.result.usage; // for the usage tracker
       res.set('X-Gateway-Provider', out.model.provider);
+      if (out.model.id !== out.requested.id) res.set('X-Gateway-Fallback-From', out.requested.id);
       res.set('X-Gateway-Cost-Usd', nanoToUsd(costNanoUsd(out.model.price, out.result.usage)).toFixed(9));
       res.set('X-Gateway-Latency-Ms', String(out.latencyMs));
```

- `v1Router` receives the `router` (provider router). Note the naming: inside, `router` is the **Express** router, so the provider router is renamed `providerRouter` on the way in.
- `X-Gateway-Fallback-From: <requested model>` when a fallback answered. The client knows its answer came from a different model.

**`src/routes/chatStream.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -23,9 +23,9 @@ import { openChatStream, toChunk, translateProviderError } from '../services/cha
 const HEARTBEAT_MS = 15_000;
 
-export async function handleChatStream(req, res, { providers, body, signal }) {
+export async function handleChatStream(req, res, { router, body, signal }) {
   // Pre-stream failures (unknown model, no key, provider 429...) throw here and
   // become normal JSON errors with the right status code.
-  const { model, iterator, first } = await openChatStream({
-    providers,
+  const { model, requested, iterator, first } = await openChatStream({
+    router,
     body,
     signal,
@@ -46,4 +46,5 @@ export async function handleChatStream(req, res, { providers, body, signal }) {
     'X-Accel-Buffering': 'no',
     'X-Gateway-Provider': model.provider,
+    ...(model.id !== requested.id && { 'X-Gateway-Fallback-From': requested.id }),
   });
   res.flushHeaders(); // send headers now, before the first token
@@ -82,4 +83,5 @@ export async function handleChatStream(req, res, { providers, body, signal }) {
     }
   } catch (err) {
+    if (err?.name === 'ProviderError') router.breakerFor(model.provider).onFailure(err);
     const appErr = translateProviderError(err, req.id);
     const safe = appErr instanceof AppError ? appErr : new AppError(500, 'internal_error', 'Something went wrong');
```

- The same fallback header for streams.
- A **mid-stream** provider failure is reported to that provider's breaker (`onFailure`), so the breaker learns about failures that happen after the first event too.

---

## 6. The chaos switch

**Chaos engineering** (made famous by Netflix's "Chaos Monkey"): break things **on purpose**, in a controlled way, to prove the system survives. Here: make a provider fail or be slow on command, and watch retries, the breaker and failover handle it.

**`src/providers/chaos.js`**

```js
// Chaos engineering switch: deliberately make a provider slow or failing, to
// SEE retries, the circuit breaker and failover work (in demos and k6 tests)
// without waiting for a real outage.
//
// Only active when CHAOS_ENABLED=true. Never enable it in production.
// State is in memory, per server instance.
import { ProviderError } from './errors.js';

export const CHAOS_KINDS = ['unavailable', 'timeout', 'rate_limited'];

export function createChaos({ random = Math.random } = {}) {
  const rules = new Map(); // provider → { failRate, failKind, latencyMs }

  async function disrupt(name, signal) {
    const rule = rules.get(name);
    if (!rule) return;
    if (rule.latencyMs) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, rule.latencyMs);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(new ProviderError('timeout', 'chaos: aborted', { provider: name })); }, { once: true });
      });
    }
    if (random() < rule.failRate) {
      throw new ProviderError(rule.failKind, `chaos: injected ${rule.failKind}`, { provider: name });
    }
  }

  /** Wrap one adapter: same contract, with chaos injected before the real call. */
  function wrap(adapter) {
    const wrapped = {
      ...adapter,
      async chat(req, ctx = {}) {
        await disrupt(adapter.name, ctx.signal);
        return adapter.chat(req, ctx);
      },
    };
    if (adapter.stream) {
      wrapped.stream = async function* stream(req, ctx = {}) {
        await disrupt(adapter.name, ctx.signal);
        yield* adapter.stream(req, ctx);
      };
    }
    return wrapped;
  }

  return {
    wrapAll(providers) {
      return Object.fromEntries(Object.entries(providers).map(([k, a]) => [k, wrap(a)]));
    },
    set(provider, { failRate = 1, failKind = 'unavailable', latencyMs = 0 }) {
      rules.set(provider, { failRate, failKind, latencyMs });
    },
    clear(provider) {
      if (provider) rules.delete(provider);
      else rules.clear();
    },
    list() {
      return [...rules].map(([provider, r]) => ({ provider, ...r }));
    },
  };
}
```

- **Only exists when `CHAOS_ENABLED=true`.** In production it's off, and the admin endpoints don't even exist.
- `rules`: provider → `{ failRate, failKind, latencyMs }`.
- `disrupt(name, signal)`: before the real call: optional extra latency (abortable), then with probability `failRate` throw a `ProviderError` of `failKind`.
- `wrap(adapter)`: the **decorator pattern**: returns an object with the **same interface** (`chat`, `stream`) that adds behaviour before delegating to the real adapter. `{ ...adapter }` copies `name` and `needsApiKey`. For streams, `yield* adapter.stream(...)` passes every event through.
- `wrapAll(providers)`: wraps every adapter at startup (in `app.js`), so chaos works for any provider without changing their code.
- `set`, `clear`, `list`: used by the admin endpoints.
- `random` injectable for deterministic tests.

**`src/schemas/admin.schemas.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -64,2 +64,12 @@ export const setProviderKeyBody = z.object({
   apiKey: z.string().trim().min(10).max(500),
 });
+
+// ---- chaos switch ----
+
+export const chaosParams = z.object({ provider: z.string().min(1).max(50) });
+
+export const chaosBody = z.object({
+  failRate: z.number().min(0).max(1).default(1), // 0.3 = 30% of calls fail
+  failKind: z.enum(['unavailable', 'timeout', 'rate_limited']).default('unavailable'),
+  latencyMs: z.number().int().min(0).max(60_000).default(0),
+});
```

- `failRate` 0–1 (0.3 = 30% of calls fail), `failKind` (one of the transient kinds), `latencyMs` up to 60 s.

**`src/routes/admin.routes.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -11,4 +11,6 @@ import {
   providerParams,
   setProviderKeyBody,
+  chaosParams,
+  chaosBody,
 } from '../schemas/admin.schemas.js';
 import * as projects from '../services/projects.service.js';
@@ -19,5 +21,5 @@ import { budgetReport } from '../services/budget.service.js';
 import { AppError } from '../lib/errors.js';
 
-export function adminRouter({ adminKey, budgets = null }) {
+export function adminRouter({ adminKey, budgets = null, router: providerRouter = null, chaos = null }) {
   const router = Router();
   router.use(adminAuth(adminKey));
@@ -91,4 +93,9 @@ export function adminRouter({ adminKey, budgets = null }) {
   // Responses only ever contain a masked hint ("…a1B2"), never the key.
 
+  // Circuit-breaker state per provider (M7).
+  router.get('/providers/health', (req, res) => {
+    res.json({ data: providerRouter?.health() ?? [] });
+  });
+
   router.get('/providers', async (req, res) => {
     res.json({ data: await providerKeys.listProviderKeys() });
@@ -109,4 +116,21 @@ export function adminRouter({ adminKey, budgets = null }) {
   });
 
+  // ---- chaos switch (only exists when CHAOS_ENABLED=true) ----
+  if (chaos) {
+    router.get('/chaos', (req, res) => res.json({ data: chaos.list() }));
+
+    router.put('/chaos/:provider', validate({ params: chaosParams, body: chaosBody }), (req, res) => {
+      const { provider } = req.valid.params;
+      if (!providerRouter?.providers[provider]) throw new AppError(404, 'provider_not_found', 'Unknown provider');
+      chaos.set(provider, req.valid.body);
+      res.json({ data: chaos.list() });
+    });
+
+    router.delete('/chaos', (req, res) => {
+      chaos.clear();
+      res.status(204).end();
+    });
+  }
+
   return router;
 }
```

- `GET /admin/providers/health`: breaker state per provider.
- `if (chaos) { ... }`: the chaos routes are only **registered** when enabled. `PUT /admin/chaos/:provider` (404 for unknown providers), `GET /admin/chaos`, `DELETE /admin/chaos` (clear all).

---

## 7. Wiring

**`src/config/config.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -58,4 +58,10 @@ const envSchema = z.object({
   // budget reservation (the actual cost is settled afterwards anyway).
   BUDGET_DEFAULT_MAX_TOKENS: z.coerce.number().int().min(1).default(1024),
+  // Resilience (M7): retries per provider before failing over, and the circuit breaker.
+  PROVIDER_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
+  BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(5),
+  BREAKER_COOLDOWN_MS: z.coerce.number().int().min(1000).default(30_000),
+  // Chaos switch (/admin/chaos) for demos and load tests. NEVER true in production.
+  CHAOS_ENABLED: bool.default('false'),
 });
 
```

**`.env.example`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -53,2 +53,11 @@ BUDGET_FAIL_OPEN=false
 # Output tokens assumed for the budget reservation when a request has no max_tokens.
 BUDGET_DEFAULT_MAX_TOKENS=1024
+
+# Resilience: retries per provider, circuit breaker threshold and cooldown.
+PROVIDER_RETRIES=2
+BREAKER_FAILURE_THRESHOLD=5
+BREAKER_COOLDOWN_MS=30000
+
+# Chaos switch (/admin/chaos) to inject provider failures in demos/load tests.
+# NEVER enable in production.
+CHAOS_ENABLED=false
```

**`src/app.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -17,4 +17,6 @@ import { createRateLimiter } from './services/rateLimiter.js';
 import { createBudgetService } from './services/budget.service.js';
 import { createProviders } from './providers/index.js';
+import { createProviderRouter } from './providers/router.js';
+import { createChaos } from './providers/chaos.js';
 import { createUsageRecorder } from './services/usageRecorder.js';
 import { UsageLog } from './models/UsageLog.js';
@@ -29,4 +31,10 @@ export function createApp({
   trustProxy = config.TRUST_PROXY,
   budgetOptions = { failOpen: config.BUDGET_FAIL_OPEN, defaultMaxTokens: config.BUDGET_DEFAULT_MAX_TOKENS },
+  resilience = {
+    retries: config.PROVIDER_RETRIES,
+    failureThreshold: config.BREAKER_FAILURE_THRESHOLD,
+    cooldownMs: config.BREAKER_COOLDOWN_MS,
+  },
+  chaosEnabled = config.CHAOS_ENABLED,
 } = {}) {
   const app = express();
@@ -36,4 +44,7 @@ export function createApp({
   const limiter = redis ? createRateLimiter(redis, { prefix: rateLimitOptions.prefix }) : null;
   const budgets = redis ? createBudgetService(redis, { prefix: budgetOptions.prefix }) : null;
+  // With chaos enabled, every adapter is wrapped so failures can be injected.
+  const chaos = chaosEnabled ? createChaos() : null;
+  const router = createProviderRouter({ providers: chaos ? chaos.wrapAll(providers) : providers, ...resilience });
   // server.js flushes this on shutdown.
   app.locals.usageRecorder = usageRecorder;
@@ -48,6 +59,6 @@ export function createApp({
 
   app.use(healthRouter(checks));
-  app.use('/admin', adminRouter({ adminKey, budgets }));
-  app.use('/v1', v1Router({ providers, usageRecorder, limiter, rateLimitOptions, budgets, budgetOptions }));
+  app.use('/admin', adminRouter({ adminKey, budgets, router, chaos }));
+  app.use('/v1', v1Router({ router, usageRecorder, limiter, rateLimitOptions, budgets, budgetOptions }));
 
   app.use(notFound);
```

- `resilience`: retries, breaker threshold and cooldown, from config (tests pass small values, e.g. `cooldownMs: 50`).
- `chaos ? chaos.wrapAll(providers) : providers`: decorate only when enabled.
- `createProviderRouter(...)`: one router for the whole app, so breakers are shared by all requests.
- The admin router gets `router` (for health) and `chaos`.

---

## 8. Tests

**`tests/providers.openai.test.js`**

```js
import { describe, it, expect, vi } from 'vitest';
import { createOpenAICompatibleProvider, toOpenAIBody, GROQ_BASE_URL } from '../src/providers/openaiCompatible.js';

const request = { model: 'openai/gpt-oss-20b', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }], maxTokens: 20, temperature: 0.5 };
const json = (status, body) => new Response(JSON.stringify(body), { status });
const groq = (fetchImpl, timeoutMs = 1000) => createOpenAICompatibleProvider({ name: 'groq', baseUrl: GROQ_BASE_URL, timeoutMs, fetchImpl });

function sse(parts) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } }), { status: 200 });
}

describe('OpenAI-compatible adapter (Groq)', () => {
  it('builds the OpenAI request body', () => {
    expect(toOpenAIBody(request)).toEqual({ model: 'openai/gpt-oss-20b', messages: request.messages, max_tokens: 20, temperature: 0.5 });
    expect(toOpenAIBody(request, { stream: true })).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('chat: posts to /chat/completions with a Bearer key and maps the answer', async () => {
    const fetchImpl = vi.fn(async () => json(200, {
      choices: [{ message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    }));
    const out = await groq(fetchImpl).chat(request, { apiKey: 'gsk_test' });
    expect(out).toEqual({ content: 'Hello!', finishReason: 'stop', usage: { promptTokens: 7, completionTokens: 3 } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(init.headers.authorization).toBe('Bearer gsk_test');
  });

  it.each([[401, 'auth'], [429, 'rate_limited'], [498, 'unavailable'], [503, 'unavailable'], [400, 'bad_request']])(
    'maps HTTP %i to %s', async (status, kind) => {
      await expect(groq(async () => json(status, {})).chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind, provider: 'groq' });
    },
  );

  it('requires a key and times out', async () => {
    await expect(groq(vi.fn()).chat(request, {})).rejects.toMatchObject({ kind: 'not_configured' });
    const hang = (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
    await expect(groq(hang, 20).chat(request, { apiKey: 'k' })).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('stream: yields deltas, reads usage from the final chunk, stops at [DONE]', async () => {
    const chunk = (o) => `data: ${JSON.stringify(o)}\n\n`;
    const fetchImpl = async () => sse([
      chunk({ choices: [{ delta: { role: 'assistant' } }] }),
      chunk({ choices: [{ delta: { content: 'Hel' } }] }),
      chunk({ choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] }),
      chunk({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
      'data: [DONE]\n\n',
    ]);
    const events = [];
    for await (const e of groq(fetchImpl).stream(request, { apiKey: 'k' })) events.push(e);
    expect(events).toEqual([
      { type: 'delta', content: 'Hel' },
      { type: 'delta', content: 'lo' },
      { type: 'done', finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 2 } },
    ]);
  });

  it('stream: also understands Groq x_groq.usage', async () => {
    const fetchImpl = async () => sse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }], x_groq: { usage: { prompt_tokens: 1, completion_tokens: 1 } } })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    const events = [];
    for await (const e of groq(fetchImpl).stream(request, { apiKey: 'k' })) events.push(e);
    expect(events.at(-1).usage).toEqual({ promptTokens: 1, completionTokens: 1 });
  });
});
```

The OpenAI-compatible adapter with fake fetch: the request body; `chat` posts to `/chat/completions` with `Bearer`; status mapping including Groq's **498 → unavailable**; missing key and timeout; streaming yields deltas, reads usage from the final chunk and stops at `[DONE]`; Groq's `x_groq.usage` is understood too.

**`tests/resilience.test.js`**

```js
import { describe, it, expect, vi } from 'vitest';
import { backoffDelay, withRetry, createCircuitBreaker } from '../src/providers/resilience.js';
import { ProviderError } from '../src/providers/errors.js';

const transient = () => new ProviderError('unavailable', 'x');
const permanent = () => new ProviderError('bad_request', 'x');

describe('backoff with full jitter', () => {
  it('grows exponentially up to the cap, scaled by a random factor', () => {
    const max = (attempt) => backoffDelay(attempt, { baseMs: 100, capMs: 1000, random: () => 0.999999 });
    expect([0, 1, 2, 3, 4, 5].map(max)).toEqual([99, 199, 399, 799, 999, 999]);
    expect(backoffDelay(3, { baseMs: 100, capMs: 1000, random: () => 0 })).toBe(0);
  });

  it('spreads retries out (jitter)', () => {
    const delays = new Set(Array.from({ length: 50 }, () => backoffDelay(3, { baseMs: 100, capMs: 10_000 })));
    expect(delays.size).toBeGreaterThan(30);
  });
});

describe('withRetry', () => {
  it('retries transient errors and returns the eventual success', async () => {
    const fn = vi.fn().mockRejectedValueOnce(transient()).mockRejectedValueOnce(transient()).mockResolvedValue('ok');
    const onRetry = vi.fn();
    await expect(withRetry(fn, { retries: 2, baseMs: 1, onRetry })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('gives up after `retries` and throws the last error', async () => {
    const fn = vi.fn().mockRejectedValue(transient());
    await expect(withRetry(fn, { retries: 2, baseMs: 1 })).rejects.toMatchObject({ kind: 'unavailable' });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('never retries non-retryable errors', async () => {
    const fn = vi.fn().mockRejectedValue(permanent());
    await expect(withRetry(fn, { retries: 5, baseMs: 1 })).rejects.toMatchObject({ kind: 'bad_request' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops waiting when the caller aborts', async () => {
    const controller = new AbortController();
    const fn = vi.fn().mockRejectedValue(transient());
    const p = withRetry(fn, { retries: 5, baseMs: 10_000, capMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('client gone')), 10);
    await expect(p).rejects.toThrow();
    expect(fn.mock.calls.length).toBeLessThan(3);
  });
});

describe('circuit breaker', () => {
  function setup() {
    let t = 0;
    const clock = { now: () => t, advance: (ms) => { t += ms; } };
    return { breaker: createCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: clock.now }), clock };
  }

  it('opens after N consecutive transient failures, then fails fast', () => {
    const { breaker } = setup();
    for (let i = 0; i < 3; i++) {
      expect(breaker.canRequest()).toBe(true);
      breaker.onFailure(transient());
    }
    expect(breaker.snapshot().state).toBe('open');
    expect(breaker.canRequest()).toBe(false);
  });

  it('a success resets the failure count', () => {
    const { breaker } = setup();
    breaker.onFailure(transient());
    breaker.onFailure(transient());
    breaker.onSuccess();
    breaker.onFailure(transient());
    expect(breaker.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
  });

  it('ignores non-retryable errors (a bad prompt is not an outage)', () => {
    const { breaker } = setup();
    for (let i = 0; i < 10; i++) breaker.onFailure(permanent());
    expect(breaker.snapshot().state).toBe('closed');
  });

  it('after the cooldown: half-open lets exactly one trial through; success closes it', () => {
    const { breaker, clock } = setup();
    for (let i = 0; i < 3; i++) breaker.onFailure(transient());
    clock.advance(1000);
    expect(breaker.snapshot().state).toBe('half_open');
    expect(breaker.canRequest()).toBe(true); // the trial
    expect(breaker.canRequest()).toBe(false); // everyone else waits
    breaker.onSuccess();
    expect(breaker.snapshot().state).toBe('closed');
    expect(breaker.canRequest()).toBe(true);
  });

  it('a failed trial re-opens the circuit for another cooldown', () => {
    const { breaker, clock } = setup();
    for (let i = 0; i < 3; i++) breaker.onFailure(transient());
    clock.advance(1000);
    breaker.canRequest();
    breaker.onFailure(transient());
    expect(breaker.snapshot().state).toBe('open');
    clock.advance(999);
    expect(breaker.canRequest()).toBe(false);
    clock.advance(1);
    expect(breaker.canRequest()).toBe(true);
  });
});
```

- **Backoff:** grows exponentially up to the cap (with `random = () => 0.999`), and **jitter spreads** delays out (many different values).
- **withRetry:** retries transient errors until success; gives up after `retries`; **never** retries non-retryable errors; stops waiting when aborted.
- **Breaker** (with a fake clock `now`): opens after N failures, then fails fast; a success resets the count; non-retryable errors are ignored; after cooldown, **exactly one** half-open trial (the second `canRequest()` says no), and success closes it; a failed trial re-opens it.

**`tests/failover.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';
import { createOpenAICompatibleProvider } from '../src/providers/openaiCompatible.js';
import { ProviderError } from '../src/providers/errors.js';
import { clearProviderKeyCache } from '../src/services/providerKeys.service.js';
import { parseSSE } from '../src/lib/sse.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const fast = { retries: 1, retryBaseMs: 1, failureThreshold: 3, cooldownMs: 60_000 };

/** A scriptable fake provider: `behaviour(n)` decides call n's outcome. */
function fakeProvider(name, behaviour) {
  const mock = createMockProvider({ name });
  const calls = { chat: 0, stream: 0 };
  return {
    calls,
    name,
    needsApiKey: false,
    async chat(req, ctx) {
      const err = behaviour(calls.chat++);
      if (err) throw new ProviderError(err, `${name} ${err}`, { provider: name });
      return mock.chat(req, ctx);
    },
    async *stream(req, ctx) {
      const err = behaviour(calls.stream++);
      if (err) throw new ProviderError(err, `${name} ${err}`, { provider: name });
      yield* mock.stream(req, ctx);
    },
  };
}

function appWith(providers, resilience = fast) {
  return createApp({ checks: {}, providers, resilience });
}

let key;
const bootstrap = appWith({ mock: createMockProvider() });
const admin = (m, url) => request(bootstrap)[m](url).set('Authorization', `Bearer ${ADMIN}`);
const chat = (app, body = {}) =>
  request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`).send({ model: 'mock-1', messages: [{ role: 'user', content: 'hi' }], ...body });

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  clearProviderKeyCache();
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  ({ body: { key } } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' }));
});

describe('retries', () => {
  it('a transient failure is retried on the same provider', async () => {
    const primary = fakeProvider('mock', (n) => (n === 0 ? 'unavailable' : null));
    const backup = fakeProvider('mock-backup', () => null);
    const res = await chat(appWith({ mock: primary, 'mock-backup': backup }));
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-1');
    expect(primary.calls.chat).toBe(2);
    expect(backup.calls.chat).toBe(0);
  });
});

describe('failover', () => {
  it('when the primary keeps failing, the fallback model answers', async () => {
    const primary = fakeProvider('mock', () => 'unavailable');
    const backup = fakeProvider('mock-backup', () => null);
    const res = await chat(appWith({ mock: primary, 'mock-backup': backup }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ model: 'mock-2', provider: 'mock-backup' });
    expect(res.headers['x-gateway-fallback-from']).toBe('mock-1');
    expect(primary.calls.chat).toBe(2); // 1 try + 1 retry, then fail over
  });

  it('does NOT fail over when the request itself is bad', async () => {
    const primary = fakeProvider('mock', () => 'bad_request');
    const backup = fakeProvider('mock-backup', () => null);
    const res = await chat(appWith({ mock: primary, 'mock-backup': backup }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('provider_rejected_request');
    expect(primary.calls.chat).toBe(1); // no retry either
    expect(backup.calls.chat).toBe(0);
  });

  it('when every candidate fails, the client gets the last error', async () => {
    const res = await chat(appWith({ mock: fakeProvider('mock', () => 'timeout'), 'mock-backup': fakeProvider('mock-backup', () => 'timeout') }));
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('provider_timeout');
  });

  it('fails over from Gemini to Groq (real adapters, fake HTTP)', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'gemini-key-123456' });
    await admin('put', '/admin/providers/groq/key').send({ apiKey: 'gsk_groq-key-123456' });
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('{}', { status: 503 }) });
    const groqFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'from groq' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }), { status: 200 }));
    const groq = createOpenAICompatibleProvider({ name: 'groq', baseUrl: 'https://groq.test/v1', timeoutMs: 1000, fetchImpl: groqFetch });

    const res = await chat(appWith({ mock: createMockProvider(), gemini, groq }), { model: 'gemini-2.5-flash-lite' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ model: 'llama-3.1-8b-instant', provider: 'groq', choices: [{ message: { content: 'from groq' } }] });
    expect(JSON.parse(groqFetch.mock.calls[0][1].body).model).toBe('llama-3.1-8b-instant');
  });

  it('skips fallbacks whose provider has no key', async () => {
    await admin('put', '/admin/providers/gemini/key').send({ apiKey: 'gemini-key-123456' });
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('{}', { status: 503 }) });
    const groqFetch = vi.fn();
    const groq = createOpenAICompatibleProvider({ name: 'groq', baseUrl: 'https://groq.test/v1', timeoutMs: 1000, fetchImpl: groqFetch });
    const res = await chat(appWith({ mock: createMockProvider(), gemini, groq }), { model: 'gemini-2.5-flash-lite' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('provider_not_configured');
    expect(groqFetch).not.toHaveBeenCalled();
  });

  it('streams fail over too, as long as nothing was sent yet', async () => {
    const app = appWith({ mock: fakeProvider('mock', () => 'unavailable'), 'mock-backup': fakeProvider('mock-backup', () => null) });
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mock-1', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-gateway-fallback-from')).toBe('mock-1');
      const events = [];
      for await (const e of parseSSE(res.body)) events.push(e);
      expect(JSON.parse(events[0].data).model).toBe('mock-2');
      expect(events.at(-1).data).toBe('[DONE]');
    } finally {
      server.close();
    }
  });
});

describe('circuit breaker in the request path', () => {
  it('opens after repeated failures, then skips the provider without calling it', async () => {
    const primary = fakeProvider('mock', () => 'unavailable');
    const backup = fakeProvider('mock-backup', () => null);
    const app = appWith({ mock: primary, 'mock-backup': backup }, { ...fast, retries: 0, failureThreshold: 2 });

    await chat(app);
    await chat(app);
    expect(primary.calls.chat).toBe(2); // two failures → circuit opens

    const res = await chat(app);
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-2');
    expect(primary.calls.chat).toBe(2); // not called again: fail fast

    const health = await request(app).get('/admin/providers/health').set('Authorization', `Bearer ${ADMIN}`);
    expect(health.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'mock', state: 'open' }),
        expect.objectContaining({ provider: 'mock-backup', state: 'closed' }),
      ]),
    );
  });

  it('with no fallback left, an open circuit answers 503 provider_circuit_open', async () => {
    const primary = fakeProvider('mock', () => 'unavailable');
    const app = appWith({ mock: primary }, { ...fast, retries: 0, failureThreshold: 1 });
    await chat(app);
    const res = await chat(app);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('provider_circuit_open');
    expect(primary.calls.chat).toBe(1);
  });
});
```

The full HTTP flow with fake providers:

- a transient failure is retried on the same provider and succeeds;
- a primary that keeps failing → the fallback answers, with `X-Gateway-Fallback-From`;
- **no failover for a bad request** (the fallback is never called);
- all candidates fail → the last error;
- **Gemini → Groq** with the **real adapters** and fake HTTP;
- fallbacks without a key are skipped;
- **streams fail over** too (before the first byte);
- the **breaker in the request path**: after repeated failures the primary isn't even called (its call counter stops increasing); with no fallback left, `503 provider_circuit_open`.

**`tests/chaos.test.js`**

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createChaos } from '../src/providers/chaos.js';
import { createMockProvider } from '../src/providers/mock.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;
const providers = () => ({ mock: createMockProvider(), 'mock-backup': createMockProvider({ name: 'mock-backup' }) });
const resilience = { retries: 0, retryBaseMs: 1, failureThreshold: 3, cooldownMs: 60_000 };

describe('chaos wrapper', () => {
  const req = { messages: [{ role: 'user', content: 'hi' }] };

  it('injects failures at the configured rate', async () => {
    let r = 0;
    const chaos = createChaos({ random: () => [0.1, 0.9][r++ % 2] }); // alternately below/above 0.5
    const { mock } = chaos.wrapAll({ mock: createMockProvider() });
    chaos.set('mock', { failRate: 0.5, failKind: 'timeout' });
    await expect(mock.chat(req)).rejects.toMatchObject({ kind: 'timeout', provider: 'mock' });
    await expect(mock.chat(req)).resolves.toMatchObject({ finishReason: 'stop' });
  });

  it('adds latency, and clearing restores normal behaviour', async () => {
    const chaos = createChaos();
    const { mock } = chaos.wrapAll({ mock: createMockProvider() });
    chaos.set('mock', { failRate: 0, latencyMs: 60 });
    const t0 = performance.now();
    await mock.chat(req);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(55);
    chaos.clear();
    await expect(mock.chat(req)).resolves.toBeTruthy();
    expect(chaos.list()).toEqual([]);
  });
});

describe('/admin/chaos', () => {
  const app = createApp({ checks: {}, providers: providers(), resilience, chaosEnabled: true });
  const admin = (m, url) => request(app)[m](url).set('Authorization', `Bearer ${ADMIN}`);
  let key;

  beforeAll(connectTestDb);
  afterAll(disconnectTestDb);
  beforeEach(async () => {
    await clearTestDb();
    await admin('delete', '/admin/chaos');
    const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
    ({ body: { key } } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'k' }));
  });

  it('breaking the primary provider makes traffic fail over (the demo)', async () => {
    const set = await admin('put', '/admin/chaos/mock').send({ failRate: 1 });
    expect(set.body.data).toEqual([{ provider: 'mock', failRate: 1, failKind: 'unavailable', latencyMs: 0 }]);

    const res = await request(app).post('/v1/chat').set('Authorization', `Bearer ${key}`)
      .send({ model: 'mock-1', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('mock-2');
  });

  it('validates input and unknown providers', async () => {
    expect((await admin('put', '/admin/chaos/mock').send({ failRate: 2 })).status).toBe(400);
    expect((await admin('put', '/admin/chaos/nope').send({})).status).toBe(404);
  });

  it('does not exist unless CHAOS_ENABLED', async () => {
    const off = createApp({ checks: {}, providers: providers(), chaosEnabled: false });
    const res = await request(off).put('/admin/chaos/mock').set('Authorization', `Bearer ${ADMIN}`).send({});
    expect(res.status).toBe(404);
  });
});
```

The chaos wrapper injects failures at the configured rate and adds latency; clearing restores normal behaviour; **the demo**: breaking the primary via `PUT /admin/chaos/mock` makes traffic fail over to `mock-2`; input validation; and the chaos routes **don't exist** unless enabled (404).

The rate-limiter test fix mentioned in Chapter 6 was committed in this milestone. If you used the fixed version there, you already have it:

**`tests/rateLimiter.test.js`** (changes from M6 to M7: `+` lines added, `-` lines removed)

```diff
@@ -29,8 +29,14 @@ describe('token bucket (Redis + Lua)', () => {
 
   it('refills continuously over time', async () => {
-    // 600/min = 10 per second. Drain it in parallel so little refills meanwhile.
-    await Promise.all(Array.from({ length: 650 }, () => limiter.take('b2', 600)));
-    expect((await limiter.take('b2', 600)).allowed).toBe(false);
-    await sleep(250); // ~2.5 tokens back
+    // 600/min = 10 per second. Take tokens until the first refusal...
+    let denied = null;
+    for (let i = 0; i < 2000 && !denied; i++) {
+      const r = await limiter.take('b2', 600);
+      if (!r.allowed) denied = r;
+    }
+    expect(denied).not.toBeNull();
+    expect(denied.retryAfterMs).toBeLessThanOrEqual(100); // next token within 0.1 s
+    // ...then wait: tokens come back continuously.
+    await sleep(250);
     expect((await limiter.take('b2', 600)).allowed).toBe(true);
   });
```

```bash
npm run test:run
```

---

## 9. Run it yourself

Get a free Groq key at <https://console.groq.com/keys>, then `GROQ_API_KEY=...` in `.env` (or `PUT /admin/providers/groq/key`).

```bash
# Groq directly
curl -s localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"llama-3.1-8b-instant","messages":[{"role":"user","content":"Say hi"}]}'
```

**The chaos demo**, free with the mock models. Set `CHAOS_ENABLED=true` in `.env` and restart.

```bash
# 1. break the primary mock provider completely
curl -s -X PUT localhost:3000/admin/chaos/mock -H "Authorization: Bearer $ADMIN" \
  -H "Content-Type: application/json" -d '{"failRate":1,"failKind":"unavailable"}'

# 2. chat with mock-1: it fails over to mock-2
curl -si localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"mock-1","messages":[{"role":"user","content":"hi"}]}' | grep -iE "x-gateway|\"model\""
# X-Gateway-Provider: mock-backup
# X-Gateway-Fallback-From: mock-1

# 3. after 5 failures the breaker opens: the primary is skipped instantly
curl -s localhost:3000/admin/providers/health -H "Authorization: Bearer $ADMIN"
# {"data":[{"provider":"mock","state":"open","consecutiveFailures":5,"retryInMs":27012},...]}

# 4. fix it, wait 30 s: half-open → one trial → closed
curl -s -X DELETE localhost:3000/admin/chaos -H "Authorization: Bearer $ADMIN"
```

Watch the server logs: `retrying provider` lines with growing, random `delayMs`, then `provider error` lines, then nothing for the primary while the circuit is open.

Turn `CHAOS_ENABLED` back to `false` afterwards.

---

## 10. Commits

```text
feat(providers): add OpenAI-compatible adapter and register Groq (chat + streaming)
feat(resilience): add retries with exponential backoff + full jitter and a circuit breaker
feat(resilience): route chat and streams through retries, per-provider circuit breakers and catalog failover chains
feat(resilience): add an opt-in chaos switch to inject provider failures and latency
```

**Next:** [Chapter 9 · M8: Dashboard](09-M8-dashboard.md)
