# M2: Provider Adapters and `POST /v1/chat`

> **Milestone 2 of 10.** The gateway now **does its real job**: a client sends one OpenAI-style request, the gateway picks the right provider (mock or Google Gemini), calls it with the gateway's own provider key, and returns one consistent answer format. Provider keys are stored **encrypted** with AES-256-GCM.

After reading this you should be able to:

- Explain the **adapter pattern** and why it makes adding Groq in M7 a one-file change.
- Explain the difference between **hashing** (M1, our API keys) and **encryption** (M2, provider keys), and when each is right.
- Explain what AES-**GCM** adds over plain AES, and the one rule you must never break (IV reuse).
- Explain **timeouts** with `AbortController`/`AbortSignal`, and why a gateway must always have one.
- Explain why a provider failure becomes **502/503/504**, never 401, for the client.
- Trace `POST /v1/chat` from header to provider and back.

**Contents:** [1. Where we are](#1-where-we-are) · [2. Concepts](#2-concepts) · [3. Architecture](#3-architecture) · [4. Flows](#4-request-flows) · [5. Code walkthrough](#5-code-walkthrough-read-in-this-order) · [6. Decisions](#6-decisions-and-trade-offs) · [7. Failure cases](#7-failure-cases) · [8. Run it yourself](#8-run-it-yourself) · [9. Interview Q&A](#9-interview-qa) · [10. Glossary](#10-glossary-and-recap)

---

## 1. Where we are

| Milestone | What it gave us |
|---|---|
| M0 | Express pipeline, config validation, Mongo + Redis, health checks, error envelope |
| M1 | Projects, API keys, `authKey` → `req.auth`, admin API |
| **M2** | **Model catalog, provider adapters (mock, Gemini), encrypted provider keys, `POST /v1/chat`, `GET /v1/models`** |

The big idea: **clients never talk to Gemini directly.** They talk to us, using *our* key format, *our* request format, and *our* error format. Behind that single front door we can swap, add or fail over between providers without any client changing a line.

```mermaid
flowchart LR
  App[Client app] -->|"Bearer gwk_...<br/>{model, messages}"| GW[Gateway<br/>POST /v1/chat]
  GW -->|model = mock-1| M[Mock adapter]
  GW -->|model = gemini-*| G[Gemini adapter]
  G -->|x-goog-api-key| GA[(Google Gemini API)]
  GW -.->|M7| Q[Groq adapter]
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class GW,M,G new
```

## 2. Concepts

### 2.1 The adapter pattern

Every provider has a different API. Gemini calls the assistant `model`, keeps the system prompt in a separate `systemInstruction` field, and reports usage as `usageMetadata.promptTokenCount`. Groq copies OpenAI's format. If the route handler knew about all of these, it would become a pile of `if (provider === 'gemini')` branches.

An **adapter** wraps something with an incompatible interface so it fits the interface *you* want (like a travel plug adapter). We define one contract, and each provider gets one adapter that fulfils it:

```js
chat(request, ctx) → Promise<{ content, finishReason, usage: { promptTokens, completionTokens } }>
```

The route only ever calls `adapter.chat()`. Adding Groq in M7 = write `groq.js` + register it. Nothing else changes. This is also the **Open/Closed principle**: open for extension (new adapters), closed for modification (route code stays untouched).

```mermaid
classDiagram
  class ProviderAdapter {
    <<contract>>
    name
    needsApiKey
    chat(request, ctx)
  }
  ProviderAdapter <|.. MockProvider
  ProviderAdapter <|.. GeminiProvider
  ProviderAdapter <|.. GroqProvider
  class GroqProvider {
    M7
  }
```

📺 [Christopher Okhravi: Adapter Pattern (Design Patterns ep 8)](https://www.youtube.com/watch?v=2PKQtcJjYvc) · [Keerti Purswani: Adapter Design Pattern with code](https://www.youtube.com/watch?v=JxveJ1pI5fc) · [Coder Army: Adapter pattern, real-world use case (Hindi)](https://www.youtube.com/watch?v=FV3x69rpwm0)

### 2.2 LLM chat APIs, tokens and the OpenAI format

A chat model takes a list of **messages** with roles: `system` (instructions), `user` (the human), `assistant` (earlier model replies, so the model "remembers" the conversation; the API itself is stateless). It returns one new assistant message.

Models read and write **tokens**, chunks of text roughly 4 English characters long. Providers **bill per token**, separately for input (prompt) and output (completion), and limits like `max_tokens` are in tokens. That's why every response we return carries `usage`, and why M3 turns it into cost.

We copied the **OpenAI Chat Completions** shape (`choices[0].message.content`, `finish_reason`, `usage.prompt_tokens`), because it is the de-facto standard: most client libraries already speak it.

`finish_reason` tells the client *why* the answer stopped: `stop` (natural end), `length` (hit `max_tokens`, so the answer is cut off), `content_filter` (blocked by safety filters).

📺 [Matt Pocock: Most devs don't understand how LLM tokens work](https://www.youtube.com/watch?v=nKSk_TiR8YA) · [Azure: LLM tokens explained in 2 minutes](https://www.youtube.com/watch?v=OjrGu0L5K7M)

### 2.3 Encryption vs hashing (again), and why provider keys are encrypted

| | Our API keys (M1) | Provider keys (M2) |
|---|---|---|
| What we need to do with it | **Compare** an incoming key | **Send** it to Gemini |
| Do we need the original back? | No | **Yes** |
| Technique | SHA-256 **hash** (one-way) | AES-256-GCM **encryption** (two-way, with a key) |

If you only need to check a value, hash it. If you need to use the value, encrypt it. The encryption key (`ENCRYPTION_KEY`) lives only in the server's environment, **never in the database**. A stolen database dump is useless without it. This is called **encryption at rest**.

### 2.4 AES-256-GCM: authenticated encryption

- **AES-256** is the symmetric cipher (same key encrypts and decrypts; 256-bit key).
- **GCM** (Galois/Counter Mode) is how AES is applied to data of any length. It also produces a 16-byte **auth tag**: a checksum only someone with the key can compute. On decryption, if even one bit of the ciphertext (or IV, or tag) was changed, `decipher.final()` **throws**. So you get *confidentiality* (nobody can read it) **and** *integrity* (nobody can secretly change it). That combination is called **AEAD** (authenticated encryption with associated data).
- The **IV** (initialisation vector, or nonce) is 12 random bytes, fresh **for every encryption**. It isn't secret; we store it next to the ciphertext. ⚠️ **Never reuse an IV with the same key** in GCM: two messages under the same key+IV leak the XOR of their plaintexts and let an attacker forge tags.

Our stored format is `v1:<iv>:<tag>:<ciphertext>` (base64). The `v1` is a **version prefix**: if we ever change algorithm or rotate `ENCRYPTION_KEY`, new rows say `v2`, and old rows can still be read and migrated.

```mermaid
flowchart LR
  P["plaintext<br/>AIzaSy..."] --> E["AES-256-GCM encrypt"]
  K[("ENCRYPTION_KEY<br/>(env only)")] --> E
  IV["random 12-byte IV<br/>(new every time)"] --> E
  E --> S["v1 : iv : tag : ciphertext<br/>→ MongoDB"]
  S --> D["decrypt + verify tag"]
  K --> D
  D -->|tag OK| P2[plaintext]
  D -->|tampered| X[throws]
```

📺 [Computerphile: AES GCM](https://www.youtube.com/watch?v=-fpVv_T4xwA) · [David Wong: What is GCM?](https://www.youtube.com/watch?v=g_eY7JXOc8U)

### 2.5 Timeouts and cancellation: `AbortController` / `AbortSignal`

A gateway that waits forever for a hung provider holds a socket, memory and a client connection for every stuck request, until the server falls over. **Every outbound call needs a timeout.**

`fetch` accepts a `signal`. When the signal aborts, fetch rejects immediately.

- `AbortSignal.timeout(ms)` aborts after `ms` with a `TimeoutError`.
- `new AbortController()` gives you a signal you abort yourself (we do this when the **client disconnects**: why keep paying for an answer nobody will read?).
- `AbortSignal.any([a, b])` aborts when *either* does. We combine "client gone" + "timeout".

Gotcha we hit: to detect a disconnect, listen to `res.on('close')` and check `res.writableFinished`, **not** `req.on('close')`, which also fires as soon as the request body has been read.

📺 [Web Dev Simplified: AbortController](https://www.youtube.com/watch?v=BeZfiCPhZbI) · [Colby Fayock: Abort fetch requests](https://www.youtube.com/watch?v=VdAlFWBUGV4) · [Code Step By Step: AbortController (Hindi)](https://www.youtube.com/watch?v=uwn2eV1-8zo)

### 2.6 Error translation: 502, 503, 504 (and why not 401)

When the gateway sits between the client and the provider, a provider failure is **not the client's fault**, so it must not look like one.

| Provider problem (our `kind`) | Client sees | Why |
|---|---|---|
| Gemini rejects *our* provider key (`auth`) | **502** `provider_auth_error` | The client's `gwk_` key was fine. A 401 would make them debug the wrong thing. |
| Gemini says 429 (`rate_limited`) | **503** `provider_rate_limited` | Temporary; try again later |
| No answer in time (`timeout`) | **504** `provider_timeout` | 504 = "the server I depend on didn't answer in time" |
| 5xx / network / bad JSON (`unavailable`) | **502** `provider_unavailable` | 502 = "got a bad or no response from upstream" |
| Gemini rejects the request (`bad_request`) | **400** `provider_rejected_request` | Something about the input (e.g. too long) |
| No key configured (`not_configured`) | **503** `provider_not_configured` | Operator must add a key |

The upstream error *text* is logged server-side but **never forwarded** to the client: it can contain internal details (and occasionally key fragments). Each kind also carries `retryable`, which M7 uses to decide on retries and failover.

📺 [Sitechecker: 5xx server errors (500, 502, 503, 504)](https://www.youtube.com/watch?v=aoo_dLVvy-I)

### 2.7 Dependency injection (again), now for providers

`createApp({ providers })` receives the provider registry instead of building it internally. Tests pass a Gemini adapter whose `fetchImpl` is a fake that returns canned JSON, so **no test ever hits the network** and failure paths (429, timeouts, bad JSON) are easy to simulate. Production uses the default `createProviders()`.

📺 [Sam Meech-Ward: Dependency Injection in JavaScript](https://www.youtube.com/watch?v=yOC0e0NMZ-E) · [Cheezy Code: What is Dependency Injection? (Hindi)](https://www.youtube.com/watch?v=DtzQkBp2M5M)

### 2.8 A model catalog

`src/providers/catalog.js` maps public model ids → `{ provider, upstream, price }`. Clients ask for `gemini-2.5-flash-lite`; only the catalog knows that means "the gemini adapter, upstream id `gemini-2.5-flash-lite`, $0.10 / $0.40 per 1M tokens". It's also an **allowlist**: a client can't make us call arbitrary upstream models. `Object.hasOwn` is used so `"model": "toString"` can't sneak through the prototype chain.

## 3. Architecture

```mermaid
flowchart TB
  subgraph Gateway
    direction TB
    RID[requestId] --> JSON[express.json 1mb]
    JSON --> AK[authKey]
    AK --> SC["requireScope('chat')"]
    SC --> V[validate chatBody]
    V --> CS[chat.service runChat]
    CS --> CAT[catalog: model → provider]
    CS --> PK[providerKeys.service<br/>DB → env → none, 30 s cache]
    CS --> REG{{provider registry}}
    REG --> MOCK[mock adapter]
    REG --> GEM[gemini adapter]
  end
  PK --> DB[(MongoDB<br/>providercredentials:<br/>v1:iv:tag:ct)]
  GEM -->|fetch + AbortSignal| G[(Gemini API)]
  classDef new fill:#ffe8d9,stroke:#d9480f,color:#000;
  class SC,V,CS,CAT,PK,REG,MOCK,GEM new
```

New collection `providercredentials`: `{ provider: 'gemini'|'groq' (unique), ciphertext, last4, timestamps }`.

## 4. Request flows

### 4.1 A successful chat

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant DB as MongoDB
  participant GM as Gemini
  C->>G: POST /v1/chat Bearer gwk_... {model, messages}
  G->>DB: find key by SHA-256 hash (authKey)
  G->>G: requireScope chat, validate body
  G->>G: catalog: gemini-2.5-flash-lite → gemini adapter
  G->>DB: providercredentials (or 30 s cache) → decrypt
  G->>GM: POST models/...:generateContent (x-goog-api-key, timeout)
  GM-->>G: candidates + usageMetadata
  G->>G: map to OpenAI format
  G-->>C: 200 chat.completion + X-Gateway-Provider, X-Gateway-Latency-Ms
```

### 4.2 Provider fails

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant GM as Gemini
  C->>G: POST /v1/chat
  G->>GM: generateContent
  GM-->>G: 429 Too Many Requests
  G->>G: ProviderError(kind=rate_limited, retryable=true)
  G->>G: log upstream detail (server only)
  G-->>C: 503 {error: {code: provider_rate_limited, details: {provider: gemini}}}
```

## 5. Code walkthrough (read in this order)

### ① `src/lib/crypto.js`: encrypt / decrypt / mask
- `encrypt`: `randomBytes(12)` IV → `createCipheriv('aes-256-gcm', key, iv)` → `update + final` → `getAuthTag()` → join as `v1:iv:tag:ct`.
- `decrypt`: split, check version, `createDecipheriv`, **`setAuthTag` before `final()`**. `final()` is where tampering is detected.
- `maskSecret`: `…1234`, the only form an admin ever sees.

### ② `src/config/config.js`
`ENCRYPTION_KEY` must decode to exactly 32 bytes (the server refuses to start otherwise). `GEMINI_API_KEY`/`GROQ_API_KEY` are optional; empty string = unset (`z.preprocess`). `PROVIDER_TIMEOUT_MS` defaults to 30 s.

### ③ `src/providers/errors.js`
`ProviderError(kind, message, {provider, upstreamStatus})` plus `retryable`. `kindFromStatus()` maps HTTP statuses. `toAppError()` maps kinds to client-facing errors **without** the upstream message.

### ④ `src/providers/catalog.js`
The allowlist of models, with prices (used in M3).

### ⑤ `src/providers/mock.js`
The reference adapter. Echoes the last user message, estimates tokens (chars/4), respects `maxTokens` (→ `finishReason: 'length'`), can simulate latency and failures (`failWith`). Used by tests, demos and load tests: free and deterministic.

### ⑥ `src/providers/gemini.js`
- `toGeminiBody`: system messages → `systemInstruction`, `assistant` → `model`, `max_tokens` → `generationConfig.maxOutputTokens`.
- `fromGeminiResponse`: joins `parts[].text`, maps `finishReason`, and counts `thoughtsTokenCount` (hidden reasoning of "thinking" models) as **completion** tokens because they're billed as output.
- `chat`: key in the **`x-goog-api-key` header** (a `?key=` query param would end up in proxy/access logs), `AbortSignal.any([client, timeout])`, then every failure → a `ProviderError` kind.

### ⑦ `src/models/ProviderCredential.js` + `src/services/providerKeys.service.js`
`setProviderKey` upserts (one row per provider). `resolveProviderKey`: DB → env → null, with a 30 s in-memory cache so chat requests don't pay a DB read + decrypt each time. `describe` returns `{configured, source, hint}`, never the key.

### ⑧ `src/schemas/chat.schemas.js`
OpenAI-style body: `model`, `messages` (1–200, roles system/user/assistant, at least one user message), `max_tokens` 1–32768, `temperature` 0–2, `stream` (rejected until M4).

### ⑨ `src/services/chat.service.js`
`resolveModel` (catalog + registry → 400 `unknown_model`), `runChat` (key → adapter → latency; ProviderError → logged + `toAppError`), `toChatCompletion` (OpenAI response shape, `chatcmpl-<uuid>` id, `provider` field as a gateway extension).

### ⑩ `src/providers/index.js`, `src/routes/v1.routes.js`, `src/app.js`
Registry built once and injected via `createApp({ providers })`. Route chain: `authKey → requireScope('chat') → validate → runChat`. `clientGoneSignal(res)` aborts the provider call if the client disconnects. `/v1/models` lists only models whose provider is wired.

### ⑪ `src/routes/admin.routes.js`
`GET /admin/providers`, `PUT /admin/providers/:provider/key`, `DELETE /admin/providers/:provider/key`.

### ⑫ Small fix: `src/middleware/errorHandler.js`
Stack traces are logged only for *unexpected* errors. A deliberate `AppError(503)` (provider down) was already logged where it happened.

### ⑬ Tests (104 total, all passing)
`crypto.test.js` (round-trip, fresh IV, tamper detection, wrong key), `providers.mock.test.js` (contract, catalog, error mapping), `providers.gemini.test.js` (mapping, URL/header, every status, timeout with a hanging fake fetch), `admin.providers.test.js` (encrypted at rest, masked, upsert, delete), `chat.test.js` (mock + Gemini end-to-end with a fake fetch, validation, scopes, errors, models list).

## 6. Decisions and trade-offs

| Decision | Alternatives | Why |
|---|---|---|
| Plain `fetch` to Gemini REST | `@google/genai` SDK | No dependency, every byte visible, easy to fake in tests. The SDK would hide the wire format we need to understand for streaming (M4). |
| OpenAI-compatible request/response | Our own format | Every client library already speaks it; less to learn for users |
| Encrypt provider keys in Mongo + env fallback | Env vars only | Rotation without redeploy via admin API; env fallback keeps simple deploys simple |
| AES-256-GCM | AES-CBC + HMAC, libsodium | GCM is authenticated in one step and built into Node; CBC without a MAC is tamperable |
| Version prefix `v1:` | Raw ciphertext | Future key rotation/algorithm change without guessing formats |
| 30 s in-memory key cache | Read Mongo every request / cache forever | One DB hit per 30 s; rotations propagate quickly across instances |
| Provider auth failure → 502 | Pass through 401 | Don't blame the client for the operator's misconfiguration |
| Don't forward upstream error text | Forward it | Can leak internals; full text stays in our logs with the request id |
| Model catalog allowlist | Pass any model string through | Controls cost and lets us price every request (M3) |
| Timeout on every call (30 s default) | None | A hung upstream must not hang the gateway |

## 7. Failure cases

| Situation | Result |
|---|---|
| Unknown model / Groq model before M7 | 400 `unknown_model` |
| No user message, bad role, temperature 5 | 400 `validation_error` with field details |
| `stream: true` | 400 `streaming_not_supported` (until M4) |
| Key lacks `chat` scope | 403 `insufficient_scope` |
| No Gemini key in DB or env | 503 `provider_not_configured` (no network call is made) |
| Gemini rejects our key | 502 `provider_auth_error` |
| Gemini 429 / quota exceeded | 503 `provider_rate_limited` |
| Gemini slower than `PROVIDER_TIMEOUT_MS` | 504 `provider_timeout` |
| Gemini 5xx, network down, HTML instead of JSON | 502 `provider_unavailable` |
| Prompt blocked by Gemini safety | 200 with `finish_reason: "content_filter"` and empty content |
| Client disconnects mid-call | Provider call aborted; nothing sent |
| Someone edits the ciphertext in Mongo | `decrypt` throws → 500 (logged), never a wrong key sent upstream |
| `ENCRYPTION_KEY` missing or wrong length | Server refuses to start |

## 8. Run it yourself

```bash
# 1) New env var (once): add to .env
node -e "console.log('ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('base64'))"

# 2) Start
npm run dev

# 3) Project + key (see M1); then:
KEY=gwk_...
curl -s localhost:3000/v1/models -H "Authorization: Bearer $KEY"

# 4) Free mock chat
curl -s localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"mock-1","messages":[{"role":"user","content":"ping"}]}'

# 5) Gemini: without a key → 503 provider_not_configured
curl -s localhost:3000/v1/chat -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"gemini-2.5-flash-lite","messages":[{"role":"user","content":"Say hi in 3 words"}],"max_tokens":30}'

# 6) Store your Gemini key (from https://aistudio.google.com/apikey), encrypted
curl -s -X PUT localhost:3000/admin/providers/gemini/key -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H 'Content-Type: application/json' -d '{"apiKey":"AIza..."}'
curl -s localhost:3000/admin/providers -H "Authorization: Bearer $ADMIN_API_KEY"   # shows only …last4
# re-run step 5 → a real answer
```

Experiments:
1. In `mongosh`, look at `db.providercredentials.findOne()`. Can you find your key? Change one character of `ciphertext` and call chat again. What happens, and why?
2. Encrypt the same string twice with `encrypt()`. Why are the outputs different?
3. Set `PROVIDER_TIMEOUT_MS=1000` and ask Gemini for a long essay. Which status do you get?
4. Store a wrong Gemini key. Which status does the client see? Why not 401?
5. Send `max_tokens: 5`. Look at `finish_reason`.
6. Send `"model": "toString"`. Why is it rejected?

## 9. Interview Q&A

**Q: Why encrypt provider keys but hash client API keys?**
A: We only ever *compare* client keys, so a one-way hash is enough and safer. Provider keys must be *sent* to the provider, so we need the plaintext back, which requires reversible encryption with a key kept outside the database.

**Q: What does GCM give you that plain AES-CTR/CBC doesn't?**
A: Integrity. GCM computes an authentication tag; any change to the ciphertext, IV or tag makes decryption fail. Without it, an attacker could flip bits and you'd silently decrypt garbage (or worse, chosen changes).

**Q: What's the most dangerous mistake with GCM?**
A: Reusing an IV with the same key. It leaks the XOR of the two plaintexts and allows tag forgery. We generate 12 random bytes per encryption.

**Q: How do you rotate `ENCRYPTION_KEY`?**
A: The `v1:` prefix makes it possible: add a `v2` key, decrypt rows with the old key and re-encrypt with the new one (or lazily on read), then remove the old key. Today we have one version.

**Q: Why does the adapter pattern matter here?**
A: Each provider has a different API. The adapter translates our standard request into theirs and their response/errors back. Routes depend only on the contract, so adding Groq or failover (M7) doesn't touch route code.

**Q: The provider returns 401. What should the client get?**
A: 502. The client authenticated fine with us; the failure is between the gateway and the provider. A 401 would make the client think their own key is wrong.

**Q: How do you avoid hanging when a provider stops responding?**
A: Every call has an `AbortSignal.timeout`, combined with a client-disconnect signal via `AbortSignal.any`. On timeout we return 504.

**Q: How do you test the Gemini integration without calling Google?**
A: The adapter takes `fetchImpl` as a dependency. Tests inject a fake fetch that returns canned responses, error statuses, invalid JSON, or never resolves (to test timeouts).

**Q: Why count "thinking" tokens as completion tokens?**
A: They're billed as output. Ignoring them would under-report cost in M3.

**Q: Why not forward Gemini's error message to the client?**
A: It can contain internal details (project ids, quota info, sometimes partial keys). We log it with the request id and return a stable code instead.

## 10. Glossary and recap

| Term | Meaning |
|---|---|
| Adapter | Wrapper that converts one interface into the one your code expects |
| Provider | An upstream LLM API (Gemini, Groq) |
| Model catalog | Allowlist mapping public model ids to provider + upstream id + price |
| Token | ~4 characters of text; the unit models read, write and bill by |
| `finish_reason` | Why generation stopped: `stop`, `length`, `content_filter` |
| Encryption at rest | Data is encrypted while stored; the key lives elsewhere |
| AES-256-GCM | Symmetric authenticated encryption: confidentiality + integrity |
| IV / nonce | Random, non-secret, never-reused input to each encryption |
| Auth tag | GCM's tamper-detection checksum |
| AbortSignal | Object that tells fetch (and other APIs) to stop |
| 502 / 503 / 504 | Bad upstream response / temporarily unavailable / upstream timed out |

**Recap checklist:**
- [ ] I can explain hashing vs encryption and when to use each.
- [ ] I can draw the `v1:iv:tag:ciphertext` format and say what each part is for.
- [ ] I can explain why IV reuse is catastrophic in GCM.
- [ ] I can add a new provider by writing one adapter that fulfils the contract.
- [ ] I can map every provider failure to the status the client sees, and justify it.
- [ ] I know why `res.on('close')`, not `req.on('close')`, detects client disconnects.
