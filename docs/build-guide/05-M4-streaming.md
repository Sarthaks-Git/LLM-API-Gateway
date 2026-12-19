# Chapter 5 · M4: Streaming (Server-Sent Events)

> **Goal:** with `"stream": true`, the answer arrives **word by word** while the model is still generating it, like ChatGPT's typing effect. The gateway reads Gemini's stream, translates each piece, and forwards it to the client as OpenAI-style SSE chunks. It handles: errors **before** and **after** streaming starts, slow clients (**backpressure**), stalled providers (**idle timeout**), idle connections (**heartbeat**), and clients that hang up (**disconnect**).
>
> **Code at the end of this chapter = commit `21ab062`.** Concepts and videos: [`docs/milestones/M4-sse-streaming.md`](../milestones/M4-sse-streaming.md).

**Contents:** [1. What and why](#1-what-we-are-building-and-why) · [2. SSE helpers](#2-the-sse-helpers-libssejs) · [3. Streaming adapters](#3-streaming-adapters) · [4. Chat service](#4-the-chat-service-openchatstream) · [5. Stream handler](#5-the-stream-handler-routeschatstreamjs) · [6. Route](#6-the-route) · [7. Tests](#7-tests) · [8. Run it](#8-run-it-yourself) · [9. Commits](#9-commits)

---

## 1. What we are building and why

A long answer can take 10–30 seconds to generate. Without streaming, the user stares at a spinner for 30 s, then sees everything at once. With streaming, the first words appear after ~300 ms. The **total** time is the same; the **perceived** speed is far better. The metric is called **TTFT** (time to first token).

### What is SSE?

**Server-Sent Events** is the simplest way for a server to push data over HTTP: a normal response with `Content-Type: text/event-stream` that **stays open**, and the server writes text events into it as they happen:

```text
data: {"choices":[{"delta":{"content":"Hel"}}]}

data: {"choices":[{"delta":{"content":"lo"}}]}

data: [DONE]

```

Each event is one or more `field: value` lines, followed by a **blank line**. Lines starting with `:` are comments (we use them as keep-alive pings).

| Option | Direction | Fits LLM streaming? |
|---|---|---|
| **SSE (ours)** | server → client only | **Yes.** It's plain HTTP (works through proxies, uses normal auth headers), the client sends one request and reads one long response. OpenAI, Gemini and Groq all stream with SSE. |
| WebSockets | both ways | Overkill: a separate protocol upgrade, harder through proxies and load balancers, and we don't need client → server messages mid-answer. |
| Long polling | client asks repeatedly | Wasteful and laggy. |
| Chunked JSON lines (NDJSON) | server → client | Works, but there's no browser-standard client like `EventSource`. |

### The flow

```mermaid
sequenceDiagram
  participant C as Client
  participant H as handleChatStream
  participant S as openChatStream
  participant A as Gemini adapter.stream()
  participant G as Gemini
  C->>H: POST /v1/chat {stream:true}
  H->>S: openChatStream()
  S->>A: start iterator, await FIRST event
  A->>G: POST ...:streamGenerateContent?alt=sse
  alt fails before first event (bad key, 429, down)
    A-->>S: throws ProviderError
    S-->>C: normal JSON error with a real status (502/503/504)
  else first event arrives
    G-->>A: data: {...candidates: "Hel"}
    A-->>S: {type:'delta', content:'Hel'}
    S-->>H: {iterator, first}
    H-->>C: 200 + SSE headers (status now locked)
    loop each event
      G-->>A: data: {...}
      A-->>H: delta
      H-->>C: data: {chunk}
    end
    A-->>H: {type:'done', usage}
    H-->>C: data: {final chunk + usage}  then  data: [DONE]
  end
  Note over H,C: error mid-stream → "event: error" (status is already 200)
```

### The one hard rule of streaming: the status code locks at the first byte

An HTTP response starts with the status line (`HTTP/1.1 200 OK`). Once we've sent it and started streaming, **we can't change it**. So:

- Errors **before** the first byte → a normal JSON error with the right status (503, 504...).
- Errors **after** → only possible as a special event **inside** the stream: `event: error`.

That's why we **wait for the provider's first event before sending headers**: most failures (bad key, rate limit, provider down) happen right at the start, and they still get proper status codes.

---

## 2. The SSE helpers: `lib/sse.js`

**`src/lib/sse.js`**

```js
// Server-Sent Events (SSE): reading them (from Gemini) and writing them (to our clients).
//
// SSE is plain text over a normal HTTP response that never "finishes" until
// the server is done. Each event is a few "field: value" lines followed by a
// blank line:
//
//   event: error            ← optional event name
//   data: {"text":"Hel"}    ← the payload (may span several data: lines)
//                           ← blank line = end of this event
//   : ping                  ← a line starting with ":" is a comment (keep-alive)

/**
 * Parse an SSE byte stream into events.
 * Network chunks do NOT line up with events: one chunk can hold half an event,
 * or three events. So we buffer text and only emit complete events.
 *
 * @param {AsyncIterable<Uint8Array>} body  e.g. fetch's response.body
 * @returns {AsyncGenerator<{ event: string, data: string }>}
 */
export async function* parseSSE(body) {
  const decoder = new TextDecoder(); // handles UTF-8 characters split across chunks
  let buffer = '';
  let event = 'message';
  let data = [];

  function* drain(final) {
    // Split on \n, \r\n or \r. Keep the last (possibly incomplete) line in the buffer.
    const lines = buffer.split(/\r\n|\r|\n/);
    buffer = final ? '' : lines.pop();
    for (const line of lines) {
      if (line === '') {
        if (data.length) yield { event, data: data.join('\n') };
        event = 'message';
        data = [];
      } else if (line.startsWith(':')) {
        // comment / keep-alive: ignore
      } else {
        const i = line.indexOf(':');
        const field = i === -1 ? line : line.slice(0, i);
        let value = i === -1 ? '' : line.slice(i + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'data') data.push(value);
        else if (field === 'event') event = value;
      }
    }
  }

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    yield* drain(false);
  }
  buffer += decoder.decode();
  yield* drain(true);
  if (data.length) yield { event, data: data.join('\n') }; // stream ended without a final blank line
}

/**
 * Write one SSE event and respect BACKPRESSURE: if the socket's buffer is full
 * (res.write returns false), wait for 'drain' before writing more. Otherwise a
 * slow client would make us buffer the whole answer in memory.
 */
export function writeSSE(res, data, event) {
  const text = (event ? `event: ${event}\n` : '') + `data: ${data}\n\n`;
  if (res.write(text)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done); // client gone: stop waiting
  });
}
```

### `parseSSE(body)`: reading a stream (from Gemini)

**The core problem:** network data arrives in **chunks**, and chunks don't line up with events. One chunk might contain half an event; the next one, the rest of it plus two more events. A UTF-8 character (like `é` = 2 bytes, or an emoji = 4 bytes) can even be split between two chunks. A parser that treats each chunk as complete events breaks randomly in production (and works on your laptop, where chunks happen to be whole).

- `export async function* parseSSE(body)`: an **async generator** (`async function*`). It can `await` (wait for network data) **and** `yield` (hand out values one at a time). The caller consumes it with `for await (const event of parseSSE(body))`. `body` is anything async-iterable that yields bytes, e.g. `fetch`'s `response.body`.
- `const decoder = new TextDecoder()`: converts bytes → text. With `{ stream: true }`, it **holds back** an incomplete multi-byte character until the next chunk completes it.
- `let buffer = ''`: text received but not yet processed.
- `event`, `data`: the event being assembled. `event` defaults to `'message'` (the SSE standard default).
- `function* drain(final)`: a normal generator (`function*`) that processes complete lines from the buffer:
  - `buffer.split(/\r\n|\r|\n/)`: SSE allows all three line endings.
  - `buffer = final ? '' : lines.pop()`: **the key line.** The last piece after the final newline may be an **incomplete** line, so we put it back in the buffer and wait for more data. At the very end (`final`), there's nothing more coming.
  - Empty line → the event is complete: `yield` it if it has data, then reset.
  - Line starting with `:` → comment, ignore.
  - Otherwise `field: value`: split at the **first** colon (the value may contain colons: JSON does!). One optional space after the colon is removed (the spec says so). `data` lines are **collected** (an event can have several `data:` lines, joined with `\n`); `event:` sets the name.
- `for await (const chunk of body) { buffer += decoder.decode(chunk, { stream: true }); yield* drain(false); }`: for each network chunk: add it to the buffer, emit any complete events. `yield*` delegates: every value `drain` yields is yielded by `parseSSE`.
- After the loop: `decoder.decode()` flushes the decoder; `drain(true)` processes the rest; a final event without a trailing blank line is still emitted (some servers end that way).

**Alternative:** the `eventsource-parser` npm package does exactly this. We wrote it to understand it; the tests below cover the tricky cases.

### `writeSSE(res, data, event)`: writing a stream (to our client), with backpressure

- Builds `event: <name>\n` (optional) + `data: <data>\n\n`.
- **Backpressure:** `res.write(text)` puts data in the socket's send buffer and returns `false` when that buffer is **full** (the client reads slower than we write: a phone on a bad connection). If we ignored that and kept writing, everything would pile up in our server's memory. With 1,000 slow clients, that's a crash.
  - `if (res.write(text)) return Promise.resolve()`: buffer has room → done immediately.
  - Otherwise return a promise that resolves on `'drain'` (the buffer emptied, write more) **or** `'close'` (the client is gone, stop waiting). Whichever fires first removes **both** listeners (`res.off`), so no listener leaks.
- The caller `await`s every `writeSSE`, so a slow client automatically **slows down how fast we read from Gemini**: pressure propagates back to the source. That's what "backpressure" means.

---

## 3. Streaming adapters

The adapter contract gets a second method: `stream(request, ctx)` returns an **async iterable** of events:

- `{ type: 'delta', content }`: a piece of text, zero or more times;
- `{ type: 'done', finishReason, usage }`: exactly once, last.

Errors are thrown as `ProviderError`, either before the first event or mid-stream.

### 3.1 `src/providers/mock.js`

**`src/providers/mock.js`** (changes from M3 to M4: `+` lines added, `-` lines removed)

```diff
@@ -8,4 +8,9 @@
 //     usage:   { promptTokens, completionTokens }
 //
+//   stream(request, ctx) → async iterable of events (M4):
+//     { type: 'delta', content }                         zero or more times
+//     { type: 'done', finishReason, usage }               exactly once, last
+//   Errors are thrown as ProviderError, before the first event or mid-stream.
+//
 // Routes only ever call chat(); they don't know or care which provider runs it.
 import { ProviderError } from './errors.js';
@@ -28,6 +33,29 @@ function sleep(ms, signal) {
  * @param {number} [opts.latencyMs]  pretend the model takes this long
  * @param {string} [opts.failWith]   always throw a ProviderError of this kind (for tests)
+ * @param {number} [opts.chunkDelayMs]     pause between streamed chunks
+ * @param {number} [opts.failAfterChunks]  stream: throw 'unavailable' after this many chunks (mid-stream failure)
  */
-export function createMockProvider({ latencyMs = 0, failWith } = {}) {
+export function createMockProvider({ latencyMs = 0, failWith, chunkDelayMs = 0, failAfterChunks } = {}) {
+  function reply(messages, maxTokens) {
+    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
+    let content = `Mock reply to: ${lastUser?.content ?? ''}`;
+    let finishReason = 'stop';
+    // Respect max_tokens like a real model: cut the answer off and say so.
+    if (maxTokens && estimateTokens(content) > maxTokens) {
+      content = content.slice(0, maxTokens * 4);
+      finishReason = 'length';
+    }
+    const promptTokens = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
+    return { content, finishReason, usage: { promptTokens, completionTokens: estimateTokens(content) } };
+  }
+
+  async function wait(ms, signal) {
+    try {
+      await sleep(ms, signal);
+    } catch {
+      throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
+    }
+  }
+
   return {
     name: 'mock',
@@ -35,23 +63,24 @@ export function createMockProvider({ latencyMs = 0, failWith } = {}) {
 
     async chat({ messages, maxTokens }, { signal } = {}) {
-      if (latencyMs) {
-        try {
-          await sleep(latencyMs, signal);
-        } catch {
-          throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
-        }
-      }
+      if (latencyMs) await wait(latencyMs, signal);
       if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });
+      return reply(messages, maxTokens);
+    },
 
-      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
-      let content = `Mock reply to: ${lastUser?.content ?? ''}`;
-      let finishReason = 'stop';
-      // Respect max_tokens like a real model: cut the answer off and say so.
-      if (maxTokens && estimateTokens(content) > maxTokens) {
-        content = content.slice(0, maxTokens * 4);
-        finishReason = 'length';
+    // Streams the same reply word by word (like a real model emitting tokens).
+    async *stream({ messages, maxTokens }, { signal } = {}) {
+      if (latencyMs) await wait(latencyMs, signal);
+      if (failWith) throw new ProviderError(failWith, `mock failure: ${failWith}`, { provider: 'mock' });
+      const { content, finishReason, usage } = reply(messages, maxTokens);
+      const pieces = content.match(/\S+\s*/g) ?? [];
+      for (let i = 0; i < pieces.length; i++) {
+        if (failAfterChunks !== undefined && i === failAfterChunks) {
+          throw new ProviderError('unavailable', 'mock mid-stream failure', { provider: 'mock' });
+        }
+        if (chunkDelayMs) await wait(chunkDelayMs, signal);
+        if (signal?.aborted) throw new ProviderError('timeout', 'mock aborted', { provider: 'mock' });
+        yield { type: 'delta', content: pieces[i] };
       }
-      const promptTokens = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
-      return { content, finishReason, usage: { promptTokens, completionTokens: estimateTokens(content) } };
+      yield { type: 'done', finishReason, usage };
     },
   };
```

- The reply-building code is moved into a `reply()` helper so `chat()` and `stream()` produce the **same** answer (a test checks the streamed pieces add up to the `chat()` answer).
- `wait()`: the cancellable sleep, wrapped to throw a `timeout` ProviderError.
- New test knobs: `chunkDelayMs` (a slow stream) and `failAfterChunks` (fail **mid-stream**, the hardest case to test with a real provider).
- `async *stream(...)`: an async generator method.
  - `content.match(/\S+\s*/g)`: splits into words **with** their trailing space (`"Mock "`, `"reply "`, `"to: "`), so joining the pieces gives back the exact text.
  - Each piece is `yield`ed as a `delta`; then one `done` with usage.
  - `if (signal?.aborted) throw ...`: stop if the client left.

### 3.2 `src/providers/gemini.js`

**`src/providers/gemini.js`** (changes from M3 to M4: `+` lines added, `-` lines removed)

```diff
@@ -8,4 +8,5 @@
 // fewer dependencies, and every byte on the wire is visible in this file.
 import { ProviderError, kindFromStatus } from './errors.js';
+import { parseSSE } from '../lib/sse.js';
 
 const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
@@ -44,6 +45,22 @@ export function fromGeminiResponse(json) {
     throw new ProviderError('unavailable', 'Gemini returned no candidates', { provider: 'gemini' });
   }
-  const content = (candidate.content?.parts ?? []).map((p) => p.text ?? '').join('');
-  return { content, finishReason: FINISH[candidate.finishReason] ?? 'other', usage: usageOf(json) };
+  return { content: textOf(candidate), finishReason: FINISH[candidate.finishReason] ?? 'other', usage: usageOf(json) };
+}
+
+// Visible answer text only; "thought" parts (hidden reasoning) are skipped.
+function textOf(candidate) {
+  return (candidate?.content?.parts ?? [])
+    .filter((p) => !p.thought)
+    .map((p) => p.text ?? '')
+    .join('');
+}
+
+/** Non-2xx upstream response → ProviderError. The body goes to our logs only. */
+async function httpError(res) {
+  const text = await res.text().catch(() => '');
+  return new ProviderError(kindFromStatus(res.status), `Gemini HTTP ${res.status}: ${text.slice(0, 200)}`, {
+    provider: 'gemini',
+    upstreamStatus: res.status,
+  });
 }
 
@@ -89,12 +106,5 @@ export function createGeminiProvider({ timeoutMs, fetchImpl = fetch, baseUrl = B
       }
 
-      if (!res.ok) {
-        // Read the body for our logs, but never pass it to the client.
-        const text = await res.text().catch(() => '');
-        throw new ProviderError(kindFromStatus(res.status), `Gemini HTTP ${res.status}: ${text.slice(0, 200)}`, {
-          provider: 'gemini',
-          upstreamStatus: res.status,
-        });
-      }
+      if (!res.ok) throw await httpError(res);
 
       let json;
@@ -106,4 +116,80 @@ export function createGeminiProvider({ timeoutMs, fetchImpl = fetch, baseUrl = B
       return fromGeminiResponse(json);
     },
+
+    /**
+     * Streaming: POST ...:streamGenerateContent?alt=sse returns SSE where each
+     * `data:` line is a partial GenerateContentResponse. Usage arrives with the
+     * last chunk(s).
+     *
+     * Timeouts work differently from chat(): a long answer can legitimately
+     * stream for minutes, so a single overall timeout would cut it off. Instead
+     * we use an IDLE timeout: abort if nothing arrives for `timeoutMs`
+     * (covers both "slow to start" and "stalled mid-answer").
+     */
+    async *stream(request, { apiKey, signal } = {}) {
+      if (!apiKey) throw new ProviderError('not_configured', 'No Gemini API key', { provider: 'gemini' });
+
+      const controller = new AbortController();
+      let timedOut = false;
+      let timer;
+      const resetIdleTimer = () => {
+        clearTimeout(timer);
+        timer = setTimeout(() => {
+          timedOut = true;
+          controller.abort();
+        }, timeoutMs);
+      };
+      const onCallerAbort = () => controller.abort();
+      signal?.addEventListener('abort', onCallerAbort, { once: true });
+      const fail = (err) =>
+        err instanceof ProviderError
+          ? err
+          : new ProviderError(timedOut ? 'timeout' : 'unavailable', `Gemini stream failed: ${err?.name}`, { provider: 'gemini' });
+
+      resetIdleTimer();
+      try {
+        let res;
+        try {
+          res = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`, {
+            method: 'POST',
+            headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
+            body: JSON.stringify(toGeminiBody(request)),
+            signal: controller.signal,
+          });
+        } catch (err) {
+          throw fail(err);
+        }
+        if (!res.ok) throw await httpError(res);
+
+        let finishReason = null;
+        let usage = { promptTokens: 0, completionTokens: 0 };
+        try {
+          for await (const { data } of parseSSE(res.body)) {
+            resetIdleTimer();
+            let json;
+            try {
+              json = JSON.parse(data);
+            } catch {
+              throw new ProviderError('unavailable', 'Gemini sent an invalid stream chunk', { provider: 'gemini' });
+            }
+            const candidate = json.candidates?.[0];
+            if (candidate?.finishReason) finishReason = FINISH[candidate.finishReason] ?? 'other';
+            if (!candidate && json.promptFeedback?.blockReason) finishReason = 'content_filter';
+            if (json.usageMetadata) usage = usageOf(json); // cumulative: the latest wins
+            const text = textOf(candidate);
+            if (text) yield { type: 'delta', content: text };
+          }
+        } catch (err) {
+          throw fail(err);
+        }
+        yield { type: 'done', finishReason: finishReason ?? 'stop', usage };
+      } finally {
+        // Runs on success, error, AND when the consumer stops early (client
+        // disconnected): abort so the upstream connection is released.
+        clearTimeout(timer);
+        signal?.removeEventListener('abort', onCallerAbort);
+        controller.abort();
+      }
+    },
   };
 }
```

Small refactors first:

- `textOf(candidate)`: extracted, and now **skips `thought` parts**: thinking models can stream their hidden reasoning as parts marked `thought: true`; the user should only see the answer.
- `httpError(res)`: extracted, so `chat()` and `stream()` build HTTP errors identically.

The new `stream()` method:

- **URL:** `:streamGenerateContent?alt=sse`. Without `alt=sse`, Gemini streams a JSON array instead of SSE.
- **Idle timeout instead of a total timeout** (the comment explains): `chat()` gives up after 30 s total. A streamed essay can legitimately take 2 minutes, so a total timeout would cut good answers. What we really want to detect is a **stall**: "nothing has arrived for 30 s".
  - `const controller = new AbortController()`: our own abort switch for the fetch.
  - `resetIdleTimer()`: clears and restarts a 30 s timer. If it ever fires: `timedOut = true; controller.abort()`.
  - It's called once before the fetch ("slow to start") and again **for every chunk** ("stalled mid-answer").
- **Caller abort:** `signal?.addEventListener('abort', onCallerAbort, { once: true })`: if the client disconnects, abort the upstream fetch too.
- `fail(err)`: turns any non-ProviderError into one: `timeout` if our idle timer fired, otherwise `unavailable`.
- The loop: `for await (const { data } of parseSSE(res.body))`:
  - `resetIdleTimer()` on every event.
  - `JSON.parse(data)` in a try: a corrupt chunk → `unavailable`.
  - `finishReason` is remembered when it appears (usually in the last chunk).
  - `usageMetadata`: Gemini sends **cumulative** usage, so the latest one wins.
  - `if (text) yield { type: 'delta', content: text }`.
- After the loop: `yield { type: 'done', finishReason: finishReason ?? 'stop', usage }`.
- **`finally`**: this is the important cleanup. In a generator, `finally` runs when it finishes normally, when it throws, **and when the consumer stops early** (calls `iterator.return()`, which `for await` does automatically on `break`). In all three cases we clear the timer, remove the abort listener, and `controller.abort()` so the HTTP connection to Google is **released** instead of left open (Google keeps generating, and billing, until the connection closes).

---

## 4. The chat service: `openChatStream`

**`src/services/chat.service.js`** (changes from M3 to M4: `+` lines added, `-` lines removed)

```diff
@@ -31,4 +31,22 @@ export function toProviderRequest(model, body) {
  * @returns {Promise<{ result, model, latencyMs }>}
  */
+function logProviderError(err, requestId) {
+  // Full upstream detail goes to OUR logs; the client gets a clean, generic error.
+  logger.warn('provider error', {
+    requestId,
+    provider: err.provider,
+    kind: err.kind,
+    upstreamStatus: err.upstreamStatus,
+    detail: err.message,
+  });
+}
+
+/** ProviderError → logged + client-facing AppError. Anything else is a bug and is rethrown as-is. */
+export function translateProviderError(err, requestId) {
+  if (!(err instanceof ProviderError)) return err;
+  logProviderError(err, requestId);
+  return toAppError(err);
+}
+
 export async function runChat({ providers, body, signal, requestId, onResolved }) {
   const { model, adapter } = resolveModel(providers, body.model);
@@ -41,15 +59,43 @@ export async function runChat({ providers, body, signal, requestId, onResolved }
     return { result, model, latencyMs: Math.round(performance.now() - started) };
   } catch (err) {
-    if (!(err instanceof ProviderError)) throw err; // a bug: let the error handler 500 it
-    // Full upstream detail goes to OUR logs; the client gets a clean, generic error.
-    logger.warn('provider error', {
-      requestId,
-      provider: err.provider,
-      kind: err.kind,
-      upstreamStatus: err.upstreamStatus,
-      detail: err.message,
-    });
-    throw toAppError(err);
+    throw translateProviderError(err, requestId); // a non-provider error is a bug → 500
+  }
+}
+
+/**
+ * Start a streaming chat and wait for the FIRST event before returning.
+ *
+ * Why wait? Until we send the first byte, we can still answer with a normal
+ * HTTP error status (401/429/503/504...). Once SSE headers are sent the status
+ * is locked at 200 and errors can only be reported inside the stream. Waiting
+ * for the first event means most failures (bad key, rate limit, provider down)
+ * still get a proper status code.
+ */
+export async function openChatStream({ providers, body, signal, requestId, onResolved }) {
+  const { model, adapter } = resolveModel(providers, body.model);
+  onResolved?.(model);
+  if (typeof adapter.stream !== 'function') {
+    throw new AppError(400, 'streaming_not_supported', `Model "${model.id}" does not support streaming`);
   }
+  const apiKey = adapter.needsApiKey ? await resolveProviderKey(model.provider) : undefined;
+  const iterator = adapter.stream(toProviderRequest(model, body), { apiKey, signal })[Symbol.asyncIterator]();
+  try {
+    const first = await iterator.next();
+    return { model, iterator, first };
+  } catch (err) {
+    throw translateProviderError(err, requestId);
+  }
+}
+
+/** One OpenAI-style streaming chunk. */
+export function toChunk({ id, created, model }, delta, finishReason = null) {
+  return {
+    id,
+    object: 'chat.completion.chunk',
+    created,
+    model: model.id,
+    provider: model.provider,
+    choices: [{ index: 0, delta, finish_reason: finishReason }],
+  };
 }
 
```

(The JSDoc comment `@returns {Promise<{ result, model, latencyMs }>}` ended up above `logProviderError` in this refactor; it belongs to `runChat`. Harmless, but you can move it.)

- `logProviderError` and `translateProviderError(err, requestId)`: the "log the details, return a clean AppError" logic from M2, extracted because the stream handler needs it too. Non-provider errors are returned unchanged (they're bugs).
- **`openChatStream(...)`**: the "wait for the first event" idea from section 1:
  - `resolveModel` and `onResolved` as in `runChat`.
  - An adapter without a `stream` method → 400 `streaming_not_supported`.
  - `adapter.stream(...)[Symbol.asyncIterator]()`: instead of `for await`, we take the **iterator** directly, so we can pull the **first** item by hand: `await iterator.next()` → `{ value, done }`.
  - If that first pull throws (bad key, 429, provider down, timeout before any text), `translateProviderError` turns it into an AppError, and it's thrown **before any headers are sent** → a normal JSON error with the correct status.
  - Returns `{ model, iterator, first }`: the handler continues pulling from the same iterator.
- `toChunk(meta, delta, finishReason)`: builds one OpenAI `chat.completion.chunk`: the same `id` and `created` for every chunk of one answer; `delta` holds only the **new** text.

---

## 5. The stream handler: `routes/chatStream.js`

**`src/routes/chatStream.js`**

```js
// POST /v1/chat with "stream": true → Server-Sent Events.
//
// The client receives OpenAI-style chunks as the model produces them:
//
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{"role":"assistant","content":""}}]}
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"Hel"}}]}
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"lo"}}]}
//   data: {"object":"chat.completion.chunk","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{...}}
//   data: [DONE]
//
// If something fails AFTER streaming started, the status is already 200, so
// the error is sent as an SSE event instead:
//
//   event: error
//   data: {"error":{"code":"provider_unavailable","message":"...","requestId":"..."}}
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { writeSSE } from '../lib/sse.js';
import { estimateTokens } from '../providers/mock.js';
import { openChatStream, toChunk, translateProviderError } from '../services/chat.service.js';

const HEARTBEAT_MS = 15_000;

export async function handleChatStream(req, res, { providers, body, signal }) {
  // Pre-stream failures (unknown model, no key, provider 429...) throw here and
  // become normal JSON errors with the right status code.
  const { model, iterator, first } = await openChatStream({
    providers,
    body,
    signal,
    requestId: req.id,
    onResolved: (m) => {
      res.locals.model = m.id;
      res.locals.provider = m.provider;
    },
  });

  res.locals.stream = true;
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    // no-transform: proxies must not compress/buffer the stream.
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // nginx (and Render's proxy) buffer responses by default; this turns it off.
    'X-Accel-Buffering': 'no',
    'X-Gateway-Provider': model.provider,
  });
  res.flushHeaders(); // send headers now, before the first token

  // Idle connections get killed by proxies/load balancers (often after 60 s).
  // An SSE comment line every 15 s keeps the connection alive; clients ignore it.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  heartbeat.unref();

  const meta = { id: `chatcmpl-${crypto.randomUUID().replaceAll('-', '')}`, created: Math.floor(Date.now() / 1000), model };
  let streamedText = '';
  let finished = false;

  try {
    await writeSSE(res, JSON.stringify(toChunk(meta, { role: 'assistant', content: '' })));

    for (let step = first; !step.done; step = await iterator.next()) {
      if (signal.aborted) break; // client went away: stop pulling from the provider
      const event = step.value;
      if (event.type === 'delta') {
        streamedText += event.content;
        await writeSSE(res, JSON.stringify(toChunk(meta, { content: event.content })));
      } else if (event.type === 'done') {
        finished = true;
        res.locals.usage = event.usage;
        const { promptTokens, completionTokens } = event.usage;
        await writeSSE(
          res,
          JSON.stringify({
            ...toChunk(meta, {}, event.finishReason),
            usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
          }),
        );
        await writeSSE(res, '[DONE]');
      }
    }
  } catch (err) {
    const appErr = translateProviderError(err, req.id);
    const safe = appErr instanceof AppError ? appErr : new AppError(500, 'internal_error', 'Something went wrong');
    if (!(appErr instanceof AppError)) logger.error('stream failed', { requestId: req.id, name: err?.name, stack: err?.stack });
    res.locals.errorCode = safe.code;
    if (!signal.aborted) {
      await writeSSE(res, JSON.stringify({ error: { code: safe.code, message: safe.message, requestId: req.id } }), 'error');
    }
  } finally {
    clearInterval(heartbeat);
    // If we stopped early (client gone / error), let the adapter clean up
    // (the Gemini adapter aborts its upstream request in its `finally`).
    if (!finished) await iterator.return?.().catch(() => {});
    if (!finished) {
      // We were still billed by the provider for what was generated, so
      // record an ESTIMATE rather than zero.
      res.locals.usage ??= {
        promptTokens: body.messages.reduce((n, m) => n + estimateTokens(m.content), 0),
        completionTokens: streamedText ? estimateTokens(streamedText) : 0,
      };
    }
    if (!res.writableEnded) res.end();
  }
}
```

The header comment shows exactly what the client receives, including the mid-stream error format.

- `await openChatStream(...)`: if this throws, the error goes to the normal error handler: a JSON error.
- `res.locals.stream = true`: for the usage log.
- **Headers:**
  - `Content-Type: text/event-stream`: this is an SSE stream.
  - `Cache-Control: no-cache, no-transform`: don't cache; and `no-transform` tells proxies **not to compress** it (gzip buffers data until it has enough to compress, which would destroy the word-by-word effect).
  - `Connection: keep-alive`.
  - `X-Accel-Buffering: no`: nginx (and Render's proxy, which is nginx-like) **buffers** responses by default and would deliver the whole stream at the end. This header turns that off. One of the classic "works locally, broken in production" streaming bugs.
  - `res.flushHeaders()`: send the headers **now**. From here on, the status is 200 forever.
- **Heartbeat:** `setInterval(() => res.write(': ping\n\n'), 15_000)`: load balancers and proxies often close connections that are silent for 60 s. While a model is "thinking" there can be long gaps. A comment line every 15 s keeps the connection alive, and clients ignore comments. `unref()` so it never keeps the process alive.
- `meta`: the shared `id`/`created`/`model` for all chunks.
- `streamedText`: everything sent so far (used to estimate usage if we stop early).
- First write: a chunk with `{ role: 'assistant', content: '' }` (OpenAI sends the role first).
- **The main loop:** `for (let step = first; !step.done; step = await iterator.next())`: starts with the first event we already have, then keeps pulling.
  - `if (signal.aborted) break`: the client left; stop pulling from the provider.
  - `delta` → write a chunk (awaiting backpressure).
  - `done` → store usage in `res.locals.usage` (for the usage log), write a final chunk with `finish_reason` and a `usage` object, then the literal `data: [DONE]` (OpenAI's end marker).
- **`catch`: an error mid-stream.** Translate it; anything unexpected becomes a generic 500-style error (and is logged with its stack). Record the `errorCode`. If the client is still there, send it as an SSE `event: error`. No `[DONE]` is sent, so the client knows the answer is incomplete.
- **`finally`:**
  - stop the heartbeat;
  - if we didn't finish: `iterator.return?.()` tells the adapter's generator to stop, which runs **its** `finally` and aborts the Gemini request. `.catch(() => {})`: cleanup must never throw.
  - **Usage when stopped early:** the provider **still billed us** for what it generated before we stopped. Recording zero would under-report cost. So we record an **estimate**: prompt tokens from the messages, completion tokens from the text already streamed. `??=` assigns only if `res.locals.usage` isn't already set.
  - `if (!res.writableEnded) res.end()`: close the response.

---

## 6. The route

**`src/routes/v1.routes.js`** (changes from M3 to M4: `+` lines added, `-` lines removed)

```diff
@@ -4,8 +4,8 @@ import { authKey, requireScope } from '../middleware/authKey.js';
 import { validate } from '../middleware/validate.js';
 import { chatBody } from '../schemas/chat.schemas.js';
-import { AppError } from '../lib/errors.js';
 import { listModels } from '../providers/catalog.js';
 import { runChat, toChatCompletion } from '../services/chat.service.js';
 import { trackUsage } from '../middleware/trackUsage.js';
+import { handleChatStream } from './chatStream.js';
 import { costNanoUsd, nanoToUsd } from '../lib/cost.js';
 import { rangeQuery } from '../schemas/common.js';
@@ -51,11 +51,11 @@ export function v1Router({ providers, usageRecorder }) {
   router.post('/chat', trackUsage(usageRecorder), requireScope('chat'), validate({ body: chatBody }), async (req, res) => {
     const body = req.valid.body;
-    if (body.stream) {
-      throw new AppError(400, 'streaming_not_supported', 'Streaming is not supported yet; omit "stream"');
-    }
+    const signal = clientGoneSignal(res);
+    if (body.stream) return handleChatStream(req, res, { providers, body, signal });
+
     const out = await runChat({
       providers,
       body,
-      signal: clientGoneSignal(res),
+      signal,
       requestId: req.id,
       onResolved: (m) => {
```

- `const signal = clientGoneSignal(res)`: created once, used by both paths.
- `if (body.stream) return handleChatStream(...)`: the streaming branch. `return` so the non-streaming code below doesn't run.
- `trackUsage`, which runs on `'close'`, works unchanged for streams: the handler leaves the same facts in `res.locals`. That's the payoff of the M3 design.

---

## 7. Tests

**`tests/sse.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { parseSSE } from '../src/lib/sse.js';

const enc = new TextEncoder();
async function* chunks(...parts) {
  for (const p of parts) yield typeof p === 'string' ? enc.encode(p) : p;
}
async function collect(gen) {
  const out = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe('parseSSE', () => {
  it('parses simple events', async () => {
    const events = await collect(parseSSE(chunks('data: a\n\ndata: b\n\n')));
    expect(events).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'b' },
    ]);
  });

  it('handles events split across network chunks at any point', async () => {
    const text = 'data: {"x":1}\n\nevent: error\ndata: oops\n\n';
    for (let cut = 1; cut < text.length; cut++) {
      const events = await collect(parseSSE(chunks(text.slice(0, cut), text.slice(cut))));
      expect(events).toEqual([
        { event: 'message', data: '{"x":1}' },
        { event: 'error', data: 'oops' },
      ]);
    }
  });

  it('handles CRLF line endings, multi-line data and comments', async () => {
    const events = await collect(parseSSE(chunks(': ping\r\n\r\ndata: line1\r\ndata: line2\r\n\r\n')));
    expect(events).toEqual([{ event: 'message', data: 'line1\nline2' }]);
  });

  it('decodes multi-byte UTF-8 characters split between chunks', async () => {
    const bytes = enc.encode('data: नमस्ते 👋\n\n');
    const events = await collect(parseSSE(chunks(bytes.slice(0, 9), bytes.slice(9))));
    expect(events[0].data).toBe('नमस्ते 👋');
  });

  it('emits a trailing event without a final blank line', async () => {
    expect(await collect(parseSSE(chunks('data: last')))).toEqual([{ event: 'message', data: 'last' }]);
  });
});
```

The parser's hard cases: an event split across chunks **at every possible position** (the test loops over all split points); CRLF line endings, multi-line `data` and comments; a **multi-byte UTF-8 character split between chunks** (`é` cut in half); a final event without a trailing blank line. The `chunks(...)` helper builds a fake async-iterable body from strings or bytes.

**`tests/providers.stream.test.js`**

```js
import { describe, it, expect } from 'vitest';
import { createMockProvider } from '../src/providers/mock.js';
import { createGeminiProvider } from '../src/providers/gemini.js';

const request = { model: 'gemini-2.5-flash-lite', messages: [{ role: 'user', content: 'hi there' }] };

async function collect(iterable) {
  const out = [];
  for await (const e of iterable) out.push(e);
  return out;
}

/** A fake streaming HTTP response made of SSE text chunks, optionally with pauses. */
function sseResponse(parts, { delayMs = 0, status = 200 } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for (const p of parts) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        controller.enqueue(enc.encode(p));
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

const chunk = (obj) => `data: ${JSON.stringify(obj)}\r\n\r\n`;

describe('mock stream', () => {
  it('yields deltas that add up to the chat() answer, then done with usage', async () => {
    const mock = createMockProvider();
    const events = await collect(mock.stream(request));
    const done = events.at(-1);
    expect(done.type).toBe('done');
    const text = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    const full = await mock.chat(request);
    expect(text).toBe(full.content);
    expect(done.usage).toEqual(full.usage);
    expect(events.filter((e) => e.type === 'delta').length).toBeGreaterThan(1);
  });

  it('can fail mid-stream', async () => {
    const events = [];
    await expect(async () => {
      for await (const e of createMockProvider({ failAfterChunks: 2 }).stream(request)) events.push(e);
    }).rejects.toMatchObject({ kind: 'unavailable' });
    expect(events).toHaveLength(2);
  });
});

describe('Gemini stream', () => {
  it('calls streamGenerateContent?alt=sse and maps chunks to deltas + done', async () => {
    let calledUrl;
    const fetchImpl = async (url) => {
      calledUrl = url;
      return sseResponse([
        chunk({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] }),
        chunk({ candidates: [{ content: { parts: [{ thought: true, text: 'thinking...' }, { text: 'lo' }] } }] }),
        chunk({
          candidates: [{ content: { parts: [{ text: '!' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, thoughtsTokenCount: 4 },
        }),
      ]);
    };
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl });
    const events = await collect(gemini.stream(request, { apiKey: 'k' }));
    expect(calledUrl).toMatch(/:streamGenerateContent\?alt=sse$/);
    expect(events).toEqual([
      { type: 'delta', content: 'Hel' },
      { type: 'delta', content: 'lo' }, // the thought part is hidden
      { type: 'delta', content: '!' },
      { type: 'done', finishReason: 'stop', usage: { promptTokens: 3, completionTokens: 6 } },
    ]);
  });

  it('maps HTTP errors before streaming starts', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => new Response('{}', { status: 429 }) });
    await expect(collect(gemini.stream(request, { apiKey: 'k' }))).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  it('idle timeout: aborts when the stream stalls', async () => {
    // Sends one chunk, then nothing (until aborted).
    const fetchImpl = async (url, { signal }) => {
      const enc = new TextEncoder();
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(chunk({ candidates: [{ content: { parts: [{ text: 'a' }] } }] })));
          signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(body, { status: 200 });
    };
    const gemini = createGeminiProvider({ timeoutMs: 50, fetchImpl });
    const events = [];
    await expect(async () => {
      for await (const e of gemini.stream(request, { apiKey: 'k' })) events.push(e);
    }).rejects.toMatchObject({ kind: 'timeout' });
    expect(events).toEqual([{ type: 'delta', content: 'a' }]);
  });

  it('a slow but steady stream does NOT time out (idle timer resets per chunk)', async () => {
    const parts = Array.from({ length: 5 }, (_, i) => chunk({ candidates: [{ content: { parts: [{ text: String(i) }] } }] }));
    const gemini = createGeminiProvider({ timeoutMs: 80, fetchImpl: async () => sseResponse(parts, { delayMs: 30 }) });
    const events = await collect(gemini.stream(request, { apiKey: 'k' })); // 150 ms total > 80 ms timeout
    expect(events.filter((e) => e.type === 'delta').map((e) => e.content).join('')).toBe('01234');
  });

  it('invalid JSON in a chunk → unavailable', async () => {
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl: async () => sseResponse(['data: {oops\n\n']) });
    await expect(collect(gemini.stream(request, { apiKey: 'k' }))).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('stopping early aborts the upstream request', async () => {
    let upstreamSignal;
    const fetchImpl = async (url, { signal }) => {
      upstreamSignal = signal;
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: 'a' }] } }] }), chunk({ candidates: [{ content: { parts: [{ text: 'b' }] } }] })]);
    };
    const gemini = createGeminiProvider({ timeoutMs: 1000, fetchImpl });
    for await (const e of gemini.stream(request, { apiKey: 'k' })) {
      if (e.type === 'delta') break; // consumer leaves (e.g. client disconnected)
    }
    expect(upstreamSignal.aborted).toBe(true);
  });
});
```

- **mock:** the streamed deltas, joined, equal the `chat()` answer; mid-stream failure works.
- **Gemini** with a fake fetch whose body is a `ReadableStream` that the test controls:
  - the URL uses `:streamGenerateContent?alt=sse` and chunks become deltas + `done` with usage;
  - an HTTP error before streaming → the right kind;
  - **idle timeout:** a stream that stalls → `timeout`;
  - **a slow but steady stream does NOT time out**: proves the timer resets per chunk (a total timeout would fail this test);
  - an invalid JSON chunk → `unavailable`;
  - **stopping early aborts the upstream request**: the fake fetch records its `signal`, and after `iterator.return()` the test checks `signal.aborted === true`.

**`tests/chat.stream.test.js`**

```js
// Streaming tests use a real listening server + fetch, so we see exactly the
// bytes a client would see (supertest buffers responses).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { UsageLog } from '../src/models/UsageLog.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createUsageRecorder } from '../src/services/usageRecorder.js';
import { parseSSE } from '../src/lib/sse.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/db.js';

const ADMIN = process.env.ADMIN_API_KEY;

function makeServer(mockOptions) {
  const recorder = createUsageRecorder({ model: UsageLog, flushIntervalMs: 60_000 });
  const app = createApp({ checks: {}, usageRecorder: recorder, providers: { mock: createMockProvider(mockOptions) } });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  return { app, recorder, server, base };
}

const ok = makeServer();
const midFail = makeServer({ failAfterChunks: 2 });
const slow = makeServer({ chunkDelayMs: 100 });
const servers = [ok, midFail, slow];

let key;
const longPrompt = 'one two three four five six seven eight nine ten';
const streamBody = (content = longPrompt) => ({ model: 'mock-1', stream: true, messages: [{ role: 'user', content }] });

function post(base, body, signal) {
  return fetch(`${base}/v1/chat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

async function readEvents(res) {
  const events = [];
  for await (const e of parseSSE(res.body)) events.push(e);
  return events;
}

async function loggedRows({ recorder }, n = 1) {
  await vi.waitFor(() => expect(recorder.size()).toBeGreaterThanOrEqual(n), { timeout: 3000 });
  await recorder.flush();
  return UsageLog.find().lean();
}

beforeAll(connectTestDb);
afterAll(async () => {
  for (const s of servers) {
    s.server.close();
    await s.recorder.stop();
  }
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  const admin = (m, url) => request(ok.app)[m](url).set('Authorization', `Bearer ${ADMIN}`);
  const { body: project } = await admin('post', '/admin/projects').send({ name: 'bot' });
  ({ body: { key } } = await admin('post', `/admin/projects/${project.id}/keys`).send({ name: 'dev' }));
});

describe('POST /v1/chat with stream: true', () => {
  it('streams OpenAI-style chunks, then usage, then [DONE]', async () => {
    const res = await post(ok.base, streamBody('hello world'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(res.headers.get('cache-control')).toMatch(/no-cache/);
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const events = await readEvents(res);
    expect(events.at(-1).data).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e.data));
    expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '' });
    expect(chunks.every((c) => c.object === 'chat.completion.chunk' && c.id === chunks[0].id)).toBe(true);

    const text = chunks.map((c) => c.choices[0].delta.content ?? '').join('');
    expect(text).toBe('Mock reply to: hello world');

    const last = chunks.at(-1);
    expect(last.choices[0].finish_reason).toBe('stop');
    expect(last.usage.total_tokens).toBe(last.usage.prompt_tokens + last.usage.completion_tokens);

    const [row] = await loggedRows(ok);
    expect(row).toMatchObject({ status: 'success', stream: true, model: 'mock-1', completionTokens: last.usage.completion_tokens });
  });

  it('errors BEFORE the first byte are normal JSON errors with a real status', async () => {
    const res = await post(ok.base, { ...streamBody(), model: 'gemini-2.5-flash-lite' }); // not wired in this app
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('unknown_model');
  });

  it('errors AFTER streaming started arrive as an SSE error event (no [DONE])', async () => {
    const res = await post(midFail.base, streamBody());
    expect(res.status).toBe(200); // already committed when the failure happened
    const events = await readEvents(res);
    const err = events.at(-1);
    expect(err.event).toBe('error');
    expect(JSON.parse(err.data).error).toMatchObject({ code: 'provider_unavailable', requestId: expect.any(String) });
    expect(events.some((e) => e.data === '[DONE]')).toBe(false);

    const [row] = await loggedRows(midFail);
    expect(row).toMatchObject({ status: 'error', errorCode: 'provider_unavailable', stream: true, httpStatus: 200 });
    expect(row.completionTokens).toBeGreaterThan(0); // estimated from what was already streamed
  });

  it('a client disconnect stops the stream and is logged', async () => {
    const controller = new AbortController();
    const res = await post(slow.base, streamBody(), controller.signal);
    const reader = res.body.getReader();
    await reader.read(); // first bytes arrived
    controller.abort(); // user closed the tab

    const [row] = await loggedRows(slow);
    expect(row).toMatchObject({ status: 'error', errorCode: 'client_disconnected', stream: true });
  });
});
```

**Why a real server here?** Supertest **buffers** the whole response before giving it to you, so you can't observe streaming or disconnect mid-way. These tests start the app on a real port (`app.listen(0)`: port 0 = "any free port") and use `fetch`, exactly like a real client.

- three servers with different mock settings: normal, fails after 2 chunks, slow (100 ms per chunk);
- **happy path:** role chunk, content chunks, a final chunk with usage, `[DONE]`; the usage row is logged with `stream: true`;
- **errors before the first byte** → a normal JSON error with a real status;
- **errors after streaming started** → status 200, an `event: error` event, and **no** `[DONE]`;
- **client disconnect:** the test aborts its own fetch after the first chunks; the server stops and logs an error row with `client_disconnected`.

The old "streaming not supported" test is removed from `chat.test.js`:

**`tests/chat.test.js`** (changes from M3 to M4: `+` lines added, `-` lines removed)

```diff
@@ -100,10 +100,4 @@ describe('POST /v1/chat', () => {
   });
 
-  it('400 streaming_not_supported for stream: true (until M4)', async () => {
-    const res = await chat(key.key, { ...hello, stream: true });
-    expect(res.status).toBe(400);
-    expect(res.body.error.code).toBe('streaming_not_supported');
-  });
-
   it('401 without a key, 403 for a key without the chat scope', async () => {
     expect((await request(app).post('/v1/chat').send(hello)).status).toBe(401);
```

```bash
npm run test:run
```

---

## 8. Run it yourself

`curl -N` turns off curl's own buffering so you see chunks as they arrive:

```bash
curl -N localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"gemini-2.5-flash-lite","stream":true,"messages":[{"role":"user","content":"Write 5 short sentences about Redis."}]}'
```

```text
data: {"id":"chatcmpl-…","object":"chat.completion.chunk",…,"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}

data: {…"choices":[{"index":0,"delta":{"content":"Redis is an in-memory"},"finish_reason":null}]}

data: {…"choices":[{"index":0,"delta":{"content":" data store…"},"finish_reason":null}]}

data: {…"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":74,"total_tokens":85}}

data: [DONE]
```

Experiments:

1. Press Ctrl+C in the middle of a long answer → the usage log gets a row with `errorCode: client_disconnected` and estimated tokens.
2. Use the mock model with `"stream":true`: the answer arrives word by word.
3. With a wrong Gemini key → a normal JSON `502`, not a stream (error before the first byte).

In a browser, `fetch` + `response.body.getReader()` reads the same stream (the browser's built-in `EventSource` only supports GET, so LLM clients use `fetch`).

---

## 9. Commits

```text
feat(stream): add SSE parser (chunk-boundary safe) and backpressure-aware SSE writer
feat(providers): add streaming to mock and Gemini adapters with idle timeout and early-abort cleanup
feat(stream): stream /v1/chat over SSE with OpenAI chunks, in-stream errors, heartbeat and disconnect handling
```

**Next:** [Chapter 6 · M5: Rate limiting](06-M5-rate-limiting.md)
