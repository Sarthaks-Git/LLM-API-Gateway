# M4: SSE Streaming

> **Milestone 4 of 10.** With `"stream": true`, `POST /v1/chat` now sends the answer **as it is generated**, word by word, over **Server-Sent Events**, the way ChatGPT's typing effect works. The gateway reads Gemini's SSE stream, re-emits OpenAI-style chunks, handles errors that happen *after* the 200 was sent, keeps idle connections alive, respects slow clients (backpressure), and stops paying for tokens when the user closes the tab.

After reading this you should be able to:

- Explain SSE vs WebSockets vs polling, and why LLM APIs use SSE.
- Parse an SSE byte stream correctly even when network chunks split events (and UTF-8 characters) in half.
- Explain **backpressure** and how `res.write()` + `'drain'` implement it.
- Explain why streaming errors can't change the HTTP status, and the "wait for the first event" trick.
- Explain idle timeouts vs total timeouts, heartbeats, and proxy buffering.
- Use **async generators** to model a stream of events.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M0–M1 | Pipeline, projects, API keys |
| M2 | Adapters, `POST /v1/chat` (wait for the full answer) |
| M3 | Usage logs and cost per request |
| **M4** | **`stream: true` → SSE; adapter `stream()`; SSE parser/writer; in-stream errors; heartbeat; disconnect + backpressure handling** |

Why stream at all? A 500-token answer can take 5–10 s to generate. Without streaming the user stares at a spinner; with streaming the first words appear in ~300 ms (**time to first token**, TTFT). Total time is the same, but *perceived* latency drops dramatically.

## 2. Concepts

### 2.1 SSE vs WebSockets vs polling

| | Polling | SSE | WebSocket |
|---|---|---|---|
| Direction | client asks repeatedly | **server → client** | both ways |
| Protocol | plain HTTP | **plain HTTP** (one long response) | upgrade to a different protocol |
| Works through proxies, auth headers, load balancers | yes | **yes** | needs special support |
| Built-in reconnect (browser `EventSource`) | n/a | yes | no |

An LLM call is *one request in, a stream of text out*: exactly SSE's shape. That's why OpenAI, Gemini and Groq all stream with SSE.

The wire format is text: `field: value` lines, events separated by a blank line:

```
data: {"choices":[{"delta":{"content":"Hel"}}]}

data: {"choices":[{"delta":{"content":"lo"}}]}

: ping                    ← comment line (heartbeat), ignored by clients

event: error
data: {"error":{...}}

data: [DONE]
```

📺 [Hussein Nasser: Server-Sent Events crash course](https://www.youtube.com/watch?v=4HlNv1qpZFY) · [System Design School: SSE vs WebSockets](https://www.youtube.com/watch?v=X_DdIXrmWOo) · [Piyush Garg: WebSockets vs polling vs SSE (Hindi)](https://www.youtube.com/watch?v=WS352jTTkPU) · [Chai aur Code: Long polling, SSE and WebSockets (Hindi)](https://www.youtube.com/watch?v=_CCyMWSZNU4)

### 2.2 Parsing a stream: chunks ≠ messages

TCP delivers **bytes**, not events. One `read()` might return half an event, or three events, or half of a 4-byte emoji. A correct parser:

1. Decodes bytes with `TextDecoder` in `stream: true` mode, which keeps a split multi-byte character until the rest arrives.
2. Appends to a text **buffer**, splits on line breaks (`\n`, `\r\n` or `\r`), and keeps the **last, possibly incomplete line** in the buffer.
3. Emits an event only at a **blank line**.

Our test literally cuts the input at *every* possible position and checks the result never changes. That's the bug class that bites naive `chunk.split('\n\n')` code in production.

### 2.3 Async generators: a stream as a `for await` loop

```js
async function* stream() {
  yield { type: 'delta', content: 'Hel' };
  yield { type: 'delta', content: 'lo' };
  yield { type: 'done', usage };
}
for await (const e of stream()) { ... }
```

Every adapter's `stream()` is an async generator. The consumer **pulls** one event at a time, so a slow consumer naturally slows the producer. If the consumer stops early (`break`, or `iterator.return()`), the generator's **`finally` block runs**; the Gemini adapter uses that to abort its upstream HTTP request.

📺 [Andrew Burgess: Async generators in JavaScript](https://www.youtube.com/watch?v=J24rb6_5h9o)

### 2.4 Backpressure

Gemini might produce text faster than a client on a slow mobile connection can receive it. If we keep calling `res.write()`, Node buffers the excess **in memory**; with many slow clients that becomes an outage.

`res.write()` returns **`false`** when the socket's buffer is over its limit (the "high-water mark"). The correct response is to **stop and wait for the `'drain'` event**. `writeSSE()` returns a promise that resolves on `drain` (or `close`), and since our loop `await`s it before pulling the next event from the generator, the slowness propagates all the way back to the provider stream. That's backpressure.

```mermaid
flowchart RL
  C[slow client] -.->|"socket buffer full"| W["res.write() → false"]
  W -.->|"await 'drain'"| L[our for-await loop pauses]
  L -.->|"doesn't call next()"| G[adapter generator pauses]
  G -.->|"doesn't read body"| F[fetch body / TCP window fills]
  F -.-> P[Gemini slows down]
```

📺 [Software Developer Diaries: Backpressure simply explained](https://www.youtube.com/watch?v=3DTSIlj72Qs) · [Web Dev Journey: Writable streams and backpressure](https://www.youtube.com/watch?v=FS2OWxS5P_E) · [Piyush Garg: Node.js streams (Hindi)](https://www.youtube.com/watch?v=64LJJhT6Ybo)

### 2.5 Errors after the 200

The HTTP status line is the **first thing** sent. Once SSE headers are flushed, the status is locked at 200. If Gemini fails mid-answer, we can't switch to 502. So:

1. **Wait for the first event before sending headers.** `openChatStream()` calls `iterator.next()` once. Bad key, rate limit, provider down and timeout-before-start all happen here and still return proper **JSON errors with real status codes**.
2. **After that, errors become an SSE `event: error`** with the usual `{error:{code,message,requestId}}` body, and **no `[DONE]`**. Clients must treat "stream ended without `[DONE]`" as failure.

### 2.6 Timeouts for streams: idle, not total

M2's 30 s total timeout would kill a legitimate 2-minute essay. For streams we use an **idle timeout**: abort if *nothing* arrives for `PROVIDER_TIMEOUT_MS`. The timer is reset on every chunk, so it covers both "slow to start" and "stalled in the middle" without capping long answers.

### 2.7 Keeping the pipe open: heartbeat and proxy buffering

- Load balancers and proxies close connections that look idle (often after 60 s). Every 15 s we send `: ping` (an SSE comment; clients ignore it).
- nginx-style proxies **buffer** responses to send them in big pieces, which destroys streaming. `X-Accel-Buffering: no` and `Cache-Control: no-cache, no-transform` tell them not to. `res.flushHeaders()` sends headers immediately.

### 2.8 Disconnects and partial usage

When the user closes the tab, `res 'close'` fires before the response finished → our `AbortSignal` aborts → the loop stops pulling → `iterator.return()` → Gemini's `finally` aborts the upstream fetch. We stop paying for tokens nobody will read.

But tokens already generated **were** billed by the provider. If no final usage chunk arrived, we log an **estimate** (prompt + streamed text ÷ 4) instead of zero, so cost reports and budgets (M6) don't under-count.

## 3. Architecture

```mermaid
flowchart TB
  R["POST /v1/chat<br/>stream: true"] --> H[handleChatStream]
  H --> O["openChatStream<br/>resolve model, key,<br/>await first event"]
  O --> A{{adapter.stream<br/>async generator}}
  A --> MS[mock: words with delays]
  A --> GS["gemini: :streamGenerateContent?alt=sse<br/>parseSSE + idle timeout"]
  H --> WS["writeSSE<br/>(await 'drain')"]
  WS --> C[client]
  H --> HB[": ping every 15 s"]
  H -->|res.locals usage / errorCode / stream| TU[trackUsage → usage log]
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class H,O,A,MS,GS,WS,HB new
```

## 4. Request flows

### 4.1 Happy path

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant GM as Gemini
  C->>G: POST /v1/chat {stream: true}
  G->>GM: POST :streamGenerateContent?alt=sse
  GM-->>G: data: {"candidates":[...Hel...]}
  Note over G: first event OK → commit 200 + SSE headers
  G-->>C: data: chunk {role: assistant}
  G-->>C: data: chunk {content: "Hel"}
  GM-->>G: data: {...lo...}
  G-->>C: data: chunk {content: "lo"}
  GM-->>G: data: {..., finishReason: STOP, usageMetadata}
  G-->>C: data: chunk {finish_reason: stop, usage}
  G-->>C: data: [DONE]
```

### 4.2 Failure before vs after the first byte

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant GM as Gemini
  C->>G: POST /v1/chat {stream: true}
  G->>GM: stream request
  alt fails before first event
    GM-->>G: 429
    G-->>C: 503 JSON {error: provider_rate_limited}
  else fails mid-stream
    GM-->>G: data: ...Hel...
    G-->>C: 200 + data: chunk(s)
    GM--xG: connection reset
    G-->>C: event: error / data: {error: provider_unavailable}
    Note over C: no [DONE] → client knows it failed
  end
```

## 5. Code walkthrough (read in this order)

### ① `src/lib/sse.js`
- `parseSSE(body)`: async generator over bytes → `{event, data}`; buffer + `TextDecoder(stream)` + keep the last partial line; comments ignored; multi-line `data` joined.
- `writeSSE(res, data, event?)`: formats an event; if `res.write` returns `false`, returns a promise resolved on `drain`/`close`.

### ② Adapter contract, `src/providers/mock.js`
`stream()` yields the same reply as `chat()` split into words, with `chunkDelayMs` and `failAfterChunks` options for tests.

### ③ `src/providers/gemini.js` → `stream()`
`:streamGenerateContent?alt=sse`; own `AbortController` linked to the caller's signal; `resetIdleTimer()` on start and each chunk; `thought` parts filtered out; `usageMetadata` kept from the latest chunk; `finally` clears the timer and aborts upstream.

### ④ `src/services/chat.service.js`
`translateProviderError` (shared by chat + stream), `openChatStream` (resolve → key → `iterator.next()` once), `toChunk` (OpenAI `chat.completion.chunk`).

### ⑤ `src/routes/chatStream.js`
Headers + `flushHeaders`, heartbeat, role chunk, the `for (step = first; !step.done; step = await iterator.next())` loop, final usage chunk + `[DONE]`; `catch` → SSE error event; `finally` → stop heartbeat, `iterator.return()`, estimated usage if unfinished, `res.end()`.

### ⑥ `src/routes/v1.routes.js`
`if (body.stream) return handleChatStream(...)`.

### ⑦ Tests (140 total)
`sse.test.js` (every split position, CRLF, UTF-8 split, trailing event), `providers.stream.test.js` (mock parity with `chat()`, Gemini mapping, thought filtering, 429, stall → timeout, slow-but-steady → no timeout, bad JSON, early stop aborts upstream), `chat.stream.test.js` (real server + `fetch`: chunks/usage/[DONE], JSON error before start, SSE error mid-stream with estimated usage, client disconnect logged).

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| SSE | WebSockets, long polling | One-way stream over plain HTTP; what every LLM API uses |
| OpenAI chunk format + `[DONE]` | Our own events | Existing client libraries can consume it |
| Wait for the first event before headers | Send headers immediately | Most failures keep a real HTTP status |
| Idle timeout for streams | Total timeout | Long answers aren't cut off; stalls still are |
| Heartbeat comments every 15 s | None | Proxies kill idle connections |
| Hand-written SSE parser | `eventsource-parser` package | ~40 lines, fully tested, one less dependency, and you learn the format |
| Estimate usage for interrupted streams | Log zero | Providers still bill; under-counting breaks budgets |
| Usage chunk always included | Only with `stream_options.include_usage` | Simpler for clients; extra fields are ignored by OpenAI SDKs |

## 7. Failure cases

| Situation | Client sees | Usage log |
|---|---|---|
| Unknown model / no key / provider 429 before start | Normal JSON error + status | `error`, code |
| Provider breaks mid-stream | 200, chunks, then `event: error`, no `[DONE]` | `error`, `provider_unavailable`, estimated tokens |
| Provider stalls > `PROVIDER_TIMEOUT_MS` | `event: error` `provider_timeout` | `error`, `provider_timeout` |
| Client closes the connection | (gone) | `error`, `client_disconnected`; upstream aborted |
| Slow client | Data arrives at its pace; server memory stays flat | normal |
| Idle > 60 s behind a proxy | Connection kept alive by `: ping` | normal |
| Bug in our code mid-stream | `event: error` `internal_error` (no stack) | `error`, `internal_error`; stack in server logs |

## 8. Run it yourself

```bash
# -N disables curl's own buffering so you see chunks as they arrive
curl -N localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"mock-1","stream":true,"messages":[{"role":"user","content":"stream me please"}]}'

# With a Gemini key configured:
curl -N localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"gemini-2.5-flash-lite","stream":true,"messages":[{"role":"user","content":"Write 5 lines about the sea"}]}'
```

Experiments:
1. Run the Gemini stream and press Ctrl+C halfway. Find the `client_disconnected` row in `usagelogs`. Are its tokens zero?
2. Read a stream with `fetch` in the browser console, `response.body.getReader()`, and print each `read()`. Do chunk boundaries match event boundaries?
3. Set `PROVIDER_TIMEOUT_MS=1000` and stream a long essay. Does it get cut off? Why not?
4. In `tests/sse.test.js`, change the parser to `text.split('\n\n')`. Which tests fail, and why?
5. Wrap `res.write` to log its return value, then stream to a client that reads very slowly (`curl --limit-rate 100`). When does it return `false`?

## 9. Interview Q&A

**Q: Why SSE rather than WebSockets for LLM streaming?**
A: The data flows one way after a single request. SSE is plain HTTP, so auth headers, proxies, load balancers and HTTP/2 all just work, and browsers reconnect automatically. WebSockets add a bidirectional protocol we don't need.

**Q: How do you report an error once you've already sent 200?**
A: You can't change the status. We send an SSE `error` event with the standard error body and omit `[DONE]`. To minimise this, we wait for the first upstream event before committing headers, so early failures still get real status codes.

**Q: What is backpressure and how does Node expose it?**
A: When a consumer is slower than a producer, the producer must slow down or memory grows without bound. `writable.write()` returns `false` when the buffer exceeds its high-water mark; you pause until `'drain'`. Our loop awaits that before pulling the next event from the generator.

**Q: Why can't you split an SSE stream on `\n\n` per chunk?**
A: Network chunks don't align with events or even characters. You must buffer, decode UTF-8 in streaming mode, and only emit complete events.

**Q: Why an idle timeout instead of a total timeout for streams?**
A: A long answer can legitimately take minutes. An idle timeout catches stalls without capping answer length.

**Q: The user closes the tab mid-stream. What happens?**
A: `res 'close'` fires before finish → AbortController aborts → we stop iterating → the generator's `finally` aborts the upstream fetch. We log the request as `client_disconnected` with estimated usage.

**Q: Why the `: ping` lines?**
A: Proxies and load balancers close idle connections. A comment line every 15 s keeps the connection alive and is ignored by SSE clients.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| SSE | Server-Sent Events: a text event stream over one HTTP response |
| TTFT | Time to first token, what users perceive as speed |
| Chunk | One network read, unrelated to event boundaries |
| `[DONE]` | Sentinel marking a successful end of stream |
| Async generator | `async function*`, produces values consumed with `for await` |
| Backpressure | Slowing the producer to the consumer's pace |
| High-water mark | Buffer size at which `write()` starts returning false |
| `'drain'` | Event: the buffer has emptied, writing can resume |
| Idle timeout | Abort when no data arrives for N ms |
| Heartbeat | Periodic no-op message to keep a connection open |

**Recap checklist:**
- [ ] I can write the SSE wire format from memory, including comments and named events.
- [ ] I can explain why the parser keeps the last line in a buffer.
- [ ] I can explain how `await writeSSE()` creates backpressure all the way back to Gemini.
- [ ] I know which failures return JSON and which become `event: error`.
- [ ] I can explain what `iterator.return()` triggers in the Gemini adapter.
