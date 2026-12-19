# Build Guide: the LLM API Gateway, end to end

This guide lets you rebuild this project **from an empty folder to the finished, deployed product**, one milestone at a time. Every file is printed in full, exactly as it was at that milestone, and every file is explained line by line:

- **what** each line does,
- **why** it is there (what would break without it),
- **what else could have been used**, and why we didn't use it.

If you follow the chapters in order and type (or copy) the code, you end up with the same product, the same 229 tests, and the same commit history shape as this repo.

> The milestone guides in [`docs/milestones/`](../milestones/) teach the **concepts** (with videos and interview Q&A). This build guide is about the **code**. Read both: the concept first, then the code.

---

## Contents

| # | Chapter | You build | Tests at the end |
|---|---|---|---|
| 0 | **This page** | The big picture: what the product does, who uses it, how a request flows | — |
| 1 | [M0: Skeleton](01-M0-skeleton.md) | Project setup, config, logger, errors, health checks, Mongo + Redis, graceful shutdown | 14 |
| 2 | [M1: Projects and API keys](02-M1-projects-and-keys.md) | Admin auth, projects, API keys (hashed), `authKey` middleware, Zod validation | 54 |
| 3 | [M2: Providers and chat](03-M2-providers-and-chat.md) | Encryption, provider adapters (mock, Gemini), model catalog, `POST /v1/chat` | 104 |
| 4 | [M3: Usage and cost](04-M3-usage-and-cost.md) | Usage logs, cost in nano-USD, write-behind recorder, usage reports | 124 |
| 5 | [M4: Streaming](05-M4-streaming.md) | SSE parser and writer, streaming adapters, `stream: true` | 140 |
| 6 | [M5: Rate limiting](06-M5-rate-limiting.md) | Redis token bucket in Lua, requests and tokens per minute, `429` | 157 |
| 7 | [M6: Budgets](07-M6-budgets.md) | Reserve-then-settle in Redis, block / downgrade / warn, `402` | 174 |
| 8 | [M7: Resilience](08-M7-resilience.md) | Groq adapter, retries with jitter, circuit breaker, failover, chaos switch | 209 |
| 9 | [M8: Dashboard](09-M8-dashboard.md) | Aggregation analytics (p50/p95/p99) and a React dashboard | 219 |
| 10 | [M9: Production](10-M9-production.md) | Security headers, CORS, auth cache, Docker, CI, k6 load tests, Render deploy | 229 |

---

## 1. What is this product, in plain words?

Companies that use AI models (Gemini, Groq, OpenAI…) usually have **many apps** that all want to call them: a support bot, an internal search tool, a writing assistant. If every app talks to the AI providers directly, you get problems:

- Every app holds the **real provider API key**. One leak and anyone can spend your money.
- Nobody knows **which app spent how much**.
- One buggy app in a loop can **burn the whole monthly budget** in an hour.
- When Gemini is down, **every app breaks** at once.
- Every app has to learn every provider's **different API format**.

An **LLM API gateway** is one server that sits in the middle:

```mermaid
flowchart LR
  subgraph Your company
    A1[Support bot] -->|gwk_ key A| GW
    A2[Search tool] -->|gwk_ key B| GW
    A3[Writing app] -->|gwk_ key C| GW
    OP[Operator / dashboard] -->|admin token| GW
  end
  GW[LLM API Gateway] -->|real Gemini key| G[Google Gemini]
  GW -->|real Groq key| Q[Groq]
  GW --- M[(MongoDB<br/>projects, keys,<br/>usage logs)]
  GW --- R[(Redis<br/>rate limits,<br/>budgets)]
```

Each app gets its **own gateway key** (`gwk_...`). Only the gateway knows the real provider keys. The gateway checks the key, enforces limits and budgets, picks a provider, retries or fails over if it's down, streams the answer back, and logs the cost of every call.

### What the gateway does, feature by feature

| Feature | What it means for a user | Built in |
|---|---|---|
| Projects and API keys | Each app is a *project* with its own keys. Keys can be revoked instantly. | M1 |
| One API for all models | Apps send one OpenAI-style request; the gateway translates it for Gemini, Groq or the mock. | M2 |
| Encrypted provider keys | Real provider keys are stored encrypted (AES-256-GCM) in MongoDB. | M2 |
| Usage and cost | Every request is logged with tokens, cost in USD, latency and status. | M3 |
| Streaming | Answers can arrive word by word (like ChatGPT) over Server-Sent Events. | M4 |
| Rate limits | Each project gets requests-per-minute and tokens-per-minute limits. | M5 |
| Budgets | Each project gets a monthly USD budget: block, downgrade to a cheaper model, or warn. | M6 |
| Resilience | Retries, circuit breakers, and automatic failover to another provider. | M7 |
| Dashboard | Charts of requests, cost, latency (p50/p95/p99), errors, provider health. | M8 |
| Production | Security headers, Docker, CI, load tests, deploy to Render. | M9 |

---

## 2. Who uses it: the two user flows

There are two kinds of users, and they use two different doors.

| | **Operator** (you, the admin) | **Client app** (a developer's app) |
|---|---|---|
| Door | `/admin/*` and `/dashboard` | `/v1/*` |
| Credential | `ADMIN_API_KEY` (one secret, from the server's env) | A project key `gwk_...` (many, one per app) |
| Can do | Create projects, issue/revoke keys, set limits and budgets, store provider keys, read analytics, flip chaos mode | Chat, list models, see its own usage and budget |

### 2a. Operator flow (setting things up)

```mermaid
sequenceDiagram
  autonumber
  actor Op as Operator
  participant GW as Gateway /admin
  participant DB as MongoDB
  Op->>GW: PUT /admin/providers/gemini {apiKey}
  GW->>DB: store AES-256-GCM ciphertext (never the plaintext)
  GW-->>Op: {provider, masked: "AIza…x9"}
  Op->>GW: POST /admin/projects {name: "support-bot", rateLimits, budget}
  GW->>DB: insert project
  GW-->>Op: 201 {id, name, ...}
  Op->>GW: POST /admin/projects/:id/keys {name: "prod"}
  GW->>DB: insert {prefix, sha256 hash} (never the plaintext)
  GW-->>Op: 201 {key: "gwk_…" shown ONCE}
  Note over Op: Gives the gwk_ key to the app's developer
  Op->>GW: GET /admin/dashboard/overview
  GW->>DB: aggregation over usage logs
  GW-->>Op: requests, cost, p95 latency, errors…
```

Every operator call carries `Authorization: Bearer <ADMIN_API_KEY>`. The dashboard (`/dashboard`) is just a web page that asks for this token and calls the same `/admin/*` endpoints.

### 2b. Client app flow (using it)

```mermaid
sequenceDiagram
  autonumber
  participant App as Client app
  participant GW as Gateway /v1
  participant P as Provider (Gemini/Groq)
  App->>GW: POST /v1/chat  Bearer gwk_…  {model, messages}
  GW->>GW: check key, limits, budget
  GW->>P: provider-specific request (real key)
  P-->>GW: provider-specific answer
  GW-->>App: 200 OpenAI-style answer + headers (cost, provider, rate limits)
  Note over App,GW: or 401 bad key · 429 too fast · 402 over budget · 502/503 providers down
```

The app never sees a provider key, never learns which provider format is used, and gets the same response shape no matter which provider answered.

---

## 3. The internal flow: what happens inside, step by step

This is the most important diagram in the guide. Every chapter adds one or more boxes to it. Here is a `POST /v1/chat` request in the finished product, with the file that does each step:

```mermaid
flowchart TD
  IN([HTTP request arrives]) --> RID[requestId<br/><i>src/middleware/requestId.js</i><br/>give it an ID, echo X-Request-Id]
  RID --> HEL[helmet + cors<br/><i>src/app.js</i><br/>security headers, browser origin check]
  HEL --> JSON[express.json<br/>parse body, max 1 MB]
  JSON --> AUTH[authKey<br/><i>src/middleware/authKey.js</i><br/>hash key → cache or Mongo → req.auth]
  AUTH -->|bad key| E401[401]
  AUTH --> TRK[trackUsage<br/><i>src/middleware/trackUsage.js</i><br/>start timer, log row when response closes]
  TRK --> SC[requireScope 'chat']
  SC -->|missing scope| E403[403]
  SC --> RL[rateLimit<br/><i>src/middleware/rateLimit.js</i><br/>Lua token bucket in Redis]
  RL -->|too fast| E429[429 + Retry-After]
  RL --> VAL[validate<br/><i>src/middleware/validate.js</i><br/>Zod checks the body]
  VAL -->|bad body| E400[400]
  VAL --> BUD[enforceBudget<br/><i>src/middleware/enforceBudget.js</i><br/>reserve worst-case cost in Redis]
  BUD -->|no money| E402[402]
  BUD --> H{stream?}
  H -->|no| CHAT[runChat<br/><i>src/services/chat.service.js</i>]
  H -->|yes| STR[handleChatStream<br/><i>src/routes/chatStream.js</i>]
  CHAT --> ROUTER[provider router<br/><i>src/providers/router.js</i><br/>candidates: requested model + fallbacks]
  STR --> ROUTER
  ROUTER --> RES[retry + circuit breaker<br/><i>src/providers/resilience.js</i>]
  RES --> AD[adapter<br/><i>gemini.js / openaiCompatible.js / mock.js</i><br/>translate request + response]
  AD --> P[(Provider API)]
  P --> OUT([response sent])
  OUT --> CLOSE[on 'close': trackUsage logs a row,<br/>rateLimit charges tokens,<br/>enforceBudget settles real cost]
  CLOSE --> REC[usageRecorder<br/><i>src/services/usageRecorder.js</i><br/>batch insert into MongoDB every second]
```

The same thing as a numbered story:

1. **`requestId`** gives the request an ID such as `3f2c…`. Every log line and every error response carries it, so a bug report can be traced.
2. **`helmet`** adds security headers. **`cors`** (only if configured) decides which websites may call us from a browser.
3. **`express.json`** turns the JSON body text into `req.body`. Bodies over 1 MB are rejected with 413.
4. **`authKey`** reads `Authorization: Bearer gwk_...`, hashes it with SHA-256, and looks for that hash, first in a 10-second in-memory cache, then in MongoDB. It checks that the key isn't revoked or expired and that the project is active. It puts everything later steps need on `req.auth`: project id, scopes, rate limits, budget. Bad key → **401**. Too many bad keys from one IP → **429**.
5. **`trackUsage`** starts a timer and registers a listener for when the response **closes**. It does nothing else now; it acts at the end.
6. **`requireScope('chat')`** checks that this key is allowed to chat. Not allowed → **403**.
7. **`rateLimit`** runs a Lua script inside Redis that takes one token from this project's "requests per minute" bucket and checks its "tokens per minute" bucket. Empty → **429** with `Retry-After`.
8. **`validate`** checks the body against a Zod schema (`model`, `messages`, `max_tokens`, `stream`…). Wrong → **400** with details.
9. **`enforceBudget`** estimates the **worst-case** cost of this request and reserves it from the project's monthly budget in Redis (another Lua script). Not enough → **402**, or downgrade to a cheaper model, or allow with a warning header, depending on the project's policy.
10. **The handler** asks the **provider router** for a list of candidates: the requested model first, then its fallbacks from the catalog (e.g. Gemini → Groq Llama).
11. For each candidate, the **circuit breaker** checks whether that provider has been failing (if so, skip it instantly), and **retry** tries the call up to 3 times with random backoff on temporary errors.
12. The **adapter** translates our OpenAI-style request into the provider's format (Gemini's is very different), decrypts the provider key, calls the provider with a timeout, and translates the answer back.
13. The answer is sent: either one JSON object, or (with `stream: true`) a stream of `data: {...}` events.
14. When the response **closes** (success, error or disconnect), three listeners run:
    - `trackUsage` builds a usage row (tokens, cost, latency, status) and hands it to the **usage recorder**, which inserts rows into MongoDB in batches once a second (so the user never waits for the database write).
    - `rateLimit` charges the **real** token count to the tokens-per-minute bucket.
    - `enforceBudget` replaces the worst-case reservation with the **real** cost.
15. Any error thrown anywhere jumps to **`errorHandler`**, which turns it into the standard error shape:

```json
{ "error": { "code": "rate_limited", "message": "Rate limit exceeded (requests per minute)", "requestId": "3f2c…", "details": { … } } }
```

### Where the data lives, and why

| Store | Holds | Why this store |
|---|---|---|
| **MongoDB** | projects, API keys (hashes), encrypted provider keys, usage logs | Permanent records. Flexible documents. The aggregation pipeline powers the dashboard. Usage logs auto-delete after 90 days (TTL index). |
| **Redis** | rate-limit buckets, budget counters | Checked on **every** request, so it must take ~1 ms, and it must be **shared** by all server instances (an in-memory counter would let each instance allow the full limit). Lua scripts make each check atomic. |
| **Process memory** | auth cache (10 s), provider key cache, circuit-breaker state, usage batch queue | Things that are fine to lose on restart and too hot to fetch every time. |

---

## 4. The finished folder, file by file

```text
src/
  server.js                  start: connect DBs, listen, graceful shutdown          (M0)
  app.js                     build the Express app: middleware order, routers        (M0, grows every milestone)
  config/
    config.js                read + validate env vars with Zod, fail fast            (M0, grows)
    db.js                    MongoDB connection                                      (M0)
    redis.js                 Redis connection                                        (M0)
  lib/                       small pure helpers, no Express
    errors.js                AppError: status + code + message (+ details)           (M0)
    logger.js                one JSON log line per event                             (M0)
    apiKeys.js               generate gwk_ keys, SHA-256 hash, prefix                (M1)
    bearer.js                read "Authorization: Bearer x"                          (M1)
    crypto.js                AES-256-GCM encrypt/decrypt, mask secrets               (M2)
    cost.js                  token counts × price → integer nano-USD                 (M3)
    sse.js                   parse and write Server-Sent Events                      (M4)
    lua/tokenBucket.lua      atomic rate-limit bucket (runs inside Redis)            (M5)
    lua/budgetReserve.lua    atomic budget reservation (runs inside Redis)           (M6)
  middleware/                functions that run on requests, in order
    requestId.js  errorHandler.js                                                    (M0)
    validate.js  adminAuth.js  authKey.js                                            (M1)
    trackUsage.js                                                                    (M3)
    rateLimit.js                                                                     (M5)
    enforceBudget.js                                                                 (M6)
  models/                    Mongoose schemas = shape of MongoDB documents
    Project.js  ApiKey.js                                                            (M1)
    ProviderCredential.js                                                            (M2)
    UsageLog.js                                                                      (M3)
  schemas/                   Zod schemas = shape of incoming requests
    common.js  admin.schemas.js                                                      (M1)
    chat.schemas.js                                                                  (M2)
  routes/                    URL → handler wiring, thin
    health.routes.js                                                                 (M0)
    admin.routes.js  v1.routes.js                                                    (M1, grow)
    chatStream.js            the streaming branch of POST /v1/chat                   (M4)
  services/                  business logic, no req/res
    projects.service.js  apiKeys.service.js                                          (M1)
    providerKeys.service.js  chat.service.js                                         (M2)
    usage.service.js  usageRecorder.js                                               (M3)
    rateLimiter.js                                                                   (M5)
    budget.service.js                                                                (M6)
    dashboard.service.js                                                             (M8)
    authCache.js                                                                     (M9)
  providers/                 everything that talks to AI providers
    errors.js  catalog.js  mock.js  gemini.js  index.js                              (M2)
    openaiCompatible.js  resilience.js  router.js  chaos.js                          (M7)
tests/                       one file per feature, Vitest + Supertest                (every milestone)
dashboard/                   React + Vite app, built into dashboard/dist             (M8)
load/                        k6 load-test scripts                                    (M9)
Dockerfile  .dockerignore  .github/workflows/ci.yml  render.yaml                      (M9)
docker-compose.yml  .env.example  vitest.config.js  package.json                     (M0, grow)
```

### Why this layering (routes → middleware → services → models)

```mermaid
flowchart LR
  R[routes<br/>URL wiring] --> MW[middleware<br/>cross-cutting checks]
  R --> S[services<br/>business logic]
  S --> M[models<br/>MongoDB]
  S --> L[lib<br/>pure helpers]
  S --> P[providers<br/>external APIs]
```

- **Routes** stay thin: read the validated input, call a service, send the result. You can read every endpoint of the API in one file.
- **Services** never touch `req`/`res`, so they can be tested and reused without HTTP (the dashboard service is called by two routes).
- **Lib** helpers are pure functions: easiest to test.
- **Alternative:** "fat routes" (all logic inside route handlers). Fine for tiny apps, but the logic can't be reused or tested without HTTP, and files grow to thousands of lines. Another alternative is MVC with controllers; our "routes + services" is the same idea with one less layer.

### One pattern you'll see everywhere: dependency injection

`createApp({ providers, redis, usageRecorder, ... })` **receives** its dependencies instead of importing them directly. In production, `server.js` passes nothing and the defaults (real Gemini, real Redis) are used. In tests, we pass fakes: a provider that always fails, a recorder that keeps rows in an array. That is why 229 tests run in ~10 seconds without calling any real AI provider.

---

## 5. How to use this guide

**Before you start**, install:

| Tool | Version | Check with | Why |
|---|---|---|---|
| Node.js | 22 or 24 | `node -v` | Runs the gateway. Built-in `fetch`, `--watch`, `crypto`. |
| Docker Desktop | any recent | `docker -v` | Runs MongoDB and Redis locally without installing them. |
| Git | any | `git --version` | Version control, one commit per small achievement. |
| A REST client | — | — | `curl` (built in), or Postman / Thunder Client / Bruno. |

**Each chapter has the same parts:**

1. **What we're adding and why**, with the internal flow diagram for this milestone.
2. **Install** (new npm packages, if any).
3. **Files, in the order to write them.** Each file is:
   - printed in full (new files), or
   - shown as a **diff** against the previous milestone (changed files: `+` lines to add, `-` lines to remove), followed by the full new version when the change is large,
   - then explained **line by line**, with **alternatives** where there was a real choice.
4. **Tests** for the milestone, printed in full, with what each test proves.
5. **Run it yourself**: commands and expected output.
6. **Commit**: the commit messages used in this repo.

**Rules that make your copy match exactly:**

- Write the files in the order the chapter gives. Each file only imports files that already exist.
- After each chapter run `npm run test:run`. All tests must pass before you start the next chapter.
- To compare your code with this repo at any milestone, check out that milestone in a second folder:
  ```bash
  git clone https://github.com/Sarthaks-Git/LLM-API-Gateway.git reference
  cd reference
  git checkout 7e35c01   # the end of M1 (each chapter lists its commit)
  ```
  and compare files side by side in VS Code (right-click → *Select for Compare*).

**Milestone commits** (the code in each chapter is exactly the code at this commit):

| Milestone | Commit |
|---|---|
| M0 | `53dddb6` |
| M1 | `7e35c01` |
| M2 | `a5a206d` |
| M3 | `4177098` |
| M4 | `21ab062` |
| M5 | `21f457f` |
| M6 | `d7b4386` |
| M7 | `27c9ea2` |
| M8 | `85c7424` |
| M9 | `59425af` |

### JavaScript you need to be comfortable with first

You don't need to be an expert, but these must not surprise you. If one does, learn it first (any 10-minute video works):

- `const`/`let`, arrow functions, template strings `` `${x}` ``
- destructuring: `const { a, b = 5 } = obj`, `function f({ x, y } = {})`
- spread: `{ ...obj, extra: 1 }`, `[...arr]`
- `async`/`await`, `Promise.all`, `try/catch`
- ES modules: `import x from`, `import { y } from`, `export function`
- closures: a function that remembers variables from where it was created (used for every middleware factory like `rateLimit(limiter, opts)`)
- classes and `extends` (only for errors)

Start with **[Chapter 1: M0 Skeleton](01-M0-skeleton.md)**.
