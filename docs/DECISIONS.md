# Architecture Decision Records

Each decision is short: **context → options → decision → consequences**. New decisions are appended, and old ones are never rewritten. If a decision is reversed, a new ADR marks the old one *Superseded*.

---

## ADR-001: JavaScript + Express 5
- **Context:** The builder already knows the MERN stack. Time should go into gateway concepts, not a new language.
- **Options:** TypeScript + Express, Fastify, NestJS, Express 5 in JavaScript.
- **Decision:** Express 5, JavaScript, ES modules.
- **Consequences:** Express 5 forwards async errors to the error handler automatically. There are no compile-time types, so runtime validation (Zod) is used at every boundary.

## ADR-002: Validate the environment with Zod at boot
- **Context:** `process.env` is untyped and silent about typos.
- **Decision:** One Zod schema. The server refuses to start on invalid config and names the variable, never the value. The config object is frozen.
- **Consequences:** Misconfiguration surfaces at deploy time, not in a user request.

## ADR-003: Separate `app.js` (build) from `server.js` (run)
- **Decision:** `createApp(deps)` has no I/O. `server.js` owns ports, signals and DB connections.
- **Consequences:** Supertest runs the app in memory, and dependencies are injected so tests can swap in fakes.

## ADR-004: Liveness `/health` and readiness `/ready` are separate
- **Decision:** `/health` checks nothing external. `/ready` returns 503 and names the failing dependency.
- **Consequences:** A database blip removes instances from rotation without triggering a restart storm.

## ADR-005: MongoDB is required at boot, Redis is not
- **Decision:** Await Mongo before listening. Connect Redis in the background with fail-fast settings.
- **Consequences:** The gateway can't authenticate without Mongo, so it refuses to start. Redis outages are recoverable, and each Redis-backed feature decides whether to fail open or fail closed.

## ADR-006: Standard error envelope
- **Decision:** `{error:{code,message,requestId}}` for every error. `code` values are a stable contract.
- **Consequences:** Clients need one error handler. Stack traces never reach clients.

## ADR-007: Own minimal JSON logger
- **Decision:** A ~20-line logger with the same interface as pino.
- **Consequences:** Nothing hidden. It can be swapped for pino later without changing call sites.

## ADR-008: API keys (not JWT/sessions) for client apps
- **Context:** Callers are backend services, not humans in browsers.
- **Options:** Session cookies, JWT, OAuth2 client credentials, opaque API keys.
- **Decision:** Opaque random keys `gwk_` + 32 random bytes (base64url), sent as `Authorization: Bearer`.
- **Consequences:** Instant revocation, the industry-standard shape (OpenAI-compatible header), and one indexed DB lookup per request (it can be cached in Redis later).

## ADR-009: Store only the SHA-256 hash of a key (plus a display prefix)
- **Options:** Plaintext, encryption, bcrypt/Argon2, SHA-256.
- **Decision:** SHA-256 hex in a unique index, plus the first 12 chars as a non-secret prefix. The plaintext is returned once with `Cache-Control: no-store`.
- **Consequences:** A DB leak yields no usable keys. Lost keys can't be recovered, only replaced. bcrypt was rejected: keys already have 256 bits of entropy, and its random salt would prevent lookup by hash.

## ADR-010: Single admin token from the environment
- **Options:** Admin users with passwords and sessions, OAuth, one static token.
- **Decision:** `ADMIN_API_KEY` (≥ 32 chars), compared in constant time.
- **Consequences:** Minimal surface for a single-operator system. Rotating it means a redeploy. Multi-user admin can come with the dashboard (M8) if needed.

## ADR-011: Same 401 for every invalid-key reason
- **Decision:** Unknown, revoked, expired keys and disabled projects all return `401 invalid_api_key`.
- **Consequences:** No key enumeration. Operators see the real status through the admin API.

## ADR-012: Soft revocation and derived key status
- **Decision:** Revoke sets `revokedAt` (atomic and idempotent). `status` is computed from `revokedAt`/`expiresAt`, not stored.
- **Consequences:** The audit trail is kept, usage logs keep valid references, and status can't go stale.

## ADR-013: The database enforces uniqueness
- **Decision:** Unique indexes, with Mongo error 11000 translated to `409 conflict`. No check-then-insert.
- **Consequences:** Race-proof under concurrent requests.

## ADR-014: Integration tests against a real MongoDB
- **Options:** Mocks, mongodb-memory-server, a real Mongo test DB.
- **Decision:** A real local Mongo (`llm_gateway_test`), with test files run serially.
- **Consequences:** Indexes and driver errors are tested for real. CI needs a Mongo service container (M9).

## ADR-015: Adapter pattern for providers, plain fetch instead of SDKs
- **Context:** Gemini and Groq have different request, response and error formats. More providers may follow.
- **Decision:** One adapter per provider behind a single `chat()` contract and a closed set of `ProviderError` kinds. Adapters call REST with Node's built-in `fetch`, injected for tests.
- **Consequences:** Routes never branch on provider. New providers are one file. No SDK dependencies; we own the wire format (needed for streaming in M4).

## ADR-016: OpenAI-compatible chat API
- **Decision:** `POST /v1/chat` accepts and returns the OpenAI Chat Completions shape (`messages`, `max_tokens`, `choices`, `usage`).
- **Consequences:** Existing client libraries and habits work. We add only a `provider` field and two headers.

## ADR-017: Model catalog as an allowlist with prices
- **Decision:** Public model ids map to `{provider, upstream, price}` in `src/providers/catalog.js`. Unknown ids → 400 `unknown_model`.
- **Consequences:** Clients can't make us call arbitrary (expensive) models. Every request can be priced (M3). Price changes are a one-file edit.

## ADR-018: Provider keys encrypted with AES-256-GCM, env fallback
- **Options:** Env vars only; plaintext in DB; encrypted in DB; a cloud secret manager.
- **Decision:** Admin API stores keys as `v1:iv:tag:ciphertext` with `ENCRYPTION_KEY` from the environment; env vars are a fallback. Decrypted keys are cached in memory for 30 s.
- **Consequences:** Rotation without redeploy; a DB dump alone is useless. Losing `ENCRYPTION_KEY` means re-entering provider keys. A secret manager (KMS) would be the next step at larger scale.

## ADR-019: Provider failures map to 502/503/504, never to the client's 401
- **Decision:** `auth`→502, `rate_limited`→503, `timeout`→504, `unavailable`→502, `bad_request`→400, `not_configured`→503. Upstream messages are logged, not returned.
- **Consequences:** Clients aren't misled about their own credentials; no internal details leak; `retryable` is ready for M7.

## ADR-020: Integer nano-USD for all money
- **Options:** Float USD, Mongo `Decimal128`, integer minor units.
- **Decision:** `costNanoUsd` integers (1 USD = 10⁹). Convert to decimal only for display.
- **Consequences:** Exact sums; works with Redis `INCRBY` for budgets (M6). Safe up to ~$9M per counter.

## ADR-021: Write-behind usage logging with a bounded queue
- **Options:** Inline insert per request; external queue (Kafka/BullMQ); in-process batching.
- **Decision:** In-process recorder: flush every 1 s or 100 rows with `insertMany(ordered:false)`, retry on failure, cap at 10,000 rows (drop oldest), flush on shutdown.
- **Consequences:** Zero added request latency and ~100× fewer writes. Up to ~1 s of rows can be lost on a hard crash, acceptable for analytics, never used for enforcement.

## ADR-022: Log every chat outcome through one response hook
- **Decision:** `trackUsage` listens to `res 'close'`; routes and the error handler communicate through `res.locals`.
- **Consequences:** Failures and disconnects are logged without per-route try/catch; unauthenticated requests are not logged (no tenant).

## ADR-023: TTL index for retention
- **Decision:** `usagelogs.createdAt` TTL index, `USAGE_RETENTION_DAYS` (default 90).
- **Consequences:** Bounded storage with no cron job; changing the retention requires updating the index (`collMod`) on existing deployments.

## ADR-024: SSE with OpenAI-style chunks for streaming
- **Options:** WebSockets, long polling, SSE.
- **Decision:** SSE, emitting `chat.completion.chunk` events, a final chunk with `usage`, then `data: [DONE]`.
- **Consequences:** Works through standard HTTP infrastructure and OpenAI client libraries. One-way only (fine for completions).

## ADR-025: Commit the stream only after the first upstream event
- **Decision:** `openChatStream` awaits the first event before headers are flushed. Errors after that are SSE `error` events.
- **Consequences:** Most failures keep proper HTTP statuses; clients must treat a stream without `[DONE]` as failed.

## ADR-026: Idle timeout for streams, estimated usage when interrupted
- **Decision:** Streams abort after `PROVIDER_TIMEOUT_MS` without data (reset per chunk). If no final usage arrives, log an estimate (chars ÷ 4).
- **Consequences:** Long answers aren't cut off; stalls are. Interrupted streams are never logged as free.

## ADR-027: Token bucket in a Redis Lua script
- **Options:** Fixed window `INCR`, sliding log (sorted sets), sliding window counter, token bucket; library (`express-rate-limit`/`rate-limiter-flexible`) vs own.
- **Decision:** Own token bucket in Lua, `{tokens, ts}` hash per bucket, Redis `TIME`, `PEXPIRE`, loaded with `defineCommand` (EVALSHA).
- **Consequences:** Atomic across instances, exact `Retry-After`, bounded memory. Requires Redis; ~60 lines we own and test (100-concurrent atomicity test).

## ADR-028: Per-project RPM (pre-paid) + TPM (post-paid with debt)
- **Decision:** Requests cost 1 up front; tokens are charged after the response and may push the bucket negative, blocking until refilled. Limits live on the project with server defaults.
- **Consequences:** Accurate token accounting without reserving `max_tokens`; overshoot bounded by one request.

## ADR-029: Fail open on Redis outage (configurable)
- **Decision:** `RATE_LIMIT_FAIL_OPEN=true` by default; `false` returns 503.
- **Consequences:** Gateway stays available during Redis incidents at the cost of a temporarily unlimited window. Budgets (M6) are evaluated separately.

## ADR-030: Throttle failed API-key attempts per IP
- **Decision:** `authfail:<ip>` bucket (`AUTH_FAIL_PER_MINUTE`); peek before auth, take on 401; `TRUST_PROXY` hops for real IPs.
- **Consequences:** Scanners can't hammer Mongo; correct `TRUST_PROXY` is required in production (1 on Render).

## ADR-031: Budgets with reserve → settle in Redis
- **Options:** Check-then-spend; Mongo `$inc` counters; Redis reservations.
- **Decision:** Lua script reserves the worst-case estimate (`spent + reserved + estimate ≤ limit`); settle in `MULTI` on response close. UTC calendar months; 40-day key TTL.
- **Consequences:** No concurrent overspend; overshoot bounded by in-flight estimate errors. Requires Redis for enforcement.

## ADR-032: Usage logs are the source of truth for spend
- **Decision:** Missing Redis budget keys are re-seeded from `usagelogs` by a single caller (`HSETNX seeded`). Reports fall back to Mongo when Redis is down.
- **Consequences:** Redis data loss doesn't reset budgets; rows still in the write-behind buffer (≤1 s) may be missed during a re-seed.

## ADR-033: Budget policies block / downgrade / warn, 402 on block
- **Decision:** Per-project policy; downgrade uses a catalog-validated cheaper model; warn forces the reservation and flags it.
- **Consequences:** Operators choose between hard caps and graceful degradation; clients get precise status codes and headers.

## ADR-034: Budgets fail closed by default
- **Decision:** `BUDGET_FAIL_OPEN=false`: if Redis is unavailable, requests of projects WITH a budget get 503 `budget_unavailable`.
- **Consequences:** Spending promises hold during outages; projects without budgets are unaffected.

## ADR-035: One OpenAI-compatible adapter for Groq (and similar providers)
- **Decision:** `createOpenAICompatibleProvider({name, baseUrl})`; Groq is a configuration of it. Groq's 498 maps to `unavailable`.
- **Consequences:** New compatible providers cost one line plus catalog entries.

## ADR-036: Retry only transient errors, with exponential backoff + full jitter
- **Decision:** `PROVIDER_RETRIES` (2) per candidate, delay `random(0, min(2 s, 200 ms × 2^n))`, cancelled on client disconnect.
- **Consequences:** Blips are hidden; synchronized retry storms are avoided; latency bounded.

## ADR-037: Per-provider, in-memory circuit breakers
- **Decision:** Open after `BREAKER_FAILURE_THRESHOLD` (5) consecutive transient failures, for `BREAKER_COOLDOWN_MS` (30 s); half-open allows one trial. Client errors don't count.
- **Consequences:** Fail fast during outages; each instance learns independently (no shared state).

## ADR-038: Curated failover chains in the catalog; streaming failover before the first byte only
- **Decision:** `fallbacks: [...]` per model. Usage, cost and budgets use the model that actually ran; `X-Gateway-Fallback-From` tells the client.
- **Consequences:** Predictable substitutions. Budget overshoot possible if the fallback is pricier (bounded, as in ADR-031).

## ADR-039: Chaos switch is opt-in and absent by default
- **Decision:** `CHAOS_ENABLED=false` by default; when false, adapters aren't wrapped and `/admin/chaos` doesn't exist.
- **Consequences:** Failover can be demonstrated and load-tested without risk in production.

## ADR-040: Dashboard analytics computed in MongoDB with $facet and approximate $percentile
- **Decision:** One aggregation per endpoint: indexed `$match`, `$facet` breakdowns, `$percentile` (approximate) over successful requests, `$dateTrunc` buckets with server-side gap filling, bucket-size range limits.
- **Consequences:** Requires MongoDB ≥ 7.0 (Atlas is fine). Small responses; no new indexes needed.

## ADR-041: Dashboard as a same-origin static SPA with an admin token in sessionStorage
- **Options:** Separate frontend host + CORS; server-rendered pages; cookie sessions.
- **Decision:** Vite + React built into `dashboard/dist`, served by the gateway at `/dashboard`; the admin token is entered by the user, kept per tab; hashed assets immutable, `index.html` no-cache.
- **Consequences:** One deployable, no CORS, no CSRF. Single shared admin credential (multi-user auth is future work).

## ADR-042: Short-TTL in-memory cache for API key authentication
- **Context:** Profiling under k6 load: two MongoDB reads per request (key, project) were the largest per-request cost.
- **Options:** No cache; Redis cache (still a network hop); in-process cache.
- **Decision:** In-process `Map` of successful lookups keyed by key hash, TTL `AUTH_CACHE_TTL_MS` (10 s), max 10,000 entries (oldest evicted). Admin key/project changes clear it; expiry re-checked on every hit; misses never cached; a hit skips the failed-auth Redis peek.
- **Consequences:** Throughput 118 → 243 req/s. A change made on another instance takes up to the TTL to apply there (instant global revocation would need Redis pub/sub invalidation).

## ADR-043: Lean batch inserts for usage logs
- **Context:** Latency spikes exactly once per second under load; the usage flush hydrated/validated up to 100 Mongoose documents synchronously (20–70 ms event-loop stall).
- **Decision:** `insertMany(rows, { ordered: false, lean: true })`; `trackUsage` builds rows with exact stored types (ObjectIds, no `undefined`).
- **Consequences:** 0.1 ms synchronous cost per flush; throughput 243 → 334 req/s. Schema validation no longer runs on these rows, so their shape is guarded by `trackUsage` and its tests.

## ADR-044: helmet with a strict CSP; CORS opt-in by exact origin
- **Decision:** helmet defaults plus CSP `'self'`-only (no inline scripts/styles, `frame-ancestors 'none'`, `connect-src 'self'`), `upgrade-insecure-requests` off. CORS middleware mounted only when `CORS_ORIGINS` lists origins; no credentials; rate-limit/budget headers exposed.
- **Consequences:** Injected scripts can't run or exfiltrate the dashboard's admin token. Same-origin dashboard needs no CORS; server-to-server clients are unaffected.

## ADR-045: Multi-stage, non-root, read-only Docker image
- **Decision:** `node:22-alpine`; stages: dashboard build → production deps → runtime (src + prod deps + dist). `USER node`, root-owned files, exec-form CMD, Node-based HEALTHCHECK. Compose runs it `read_only` with `no-new-privileges`.
- **Consequences:** Small image without build tools or dev dependencies; graceful shutdown on SIGTERM verified (< 1 s); a compromised process can't modify code or escalate.

## ADR-046: CI gates every deploy
- **Decision:** GitHub Actions: tests on Node 22 and 24 with MongoDB 7 + Redis 7 service containers; `npm audit --omit=dev --audit-level=high` for server and dashboard; Docker build + non-root check. Render `autoDeployTrigger: checksPass`.
- **Consequences:** A red pipeline blocks production. Workflow has read-only permissions; outdated runs are cancelled.

## ADR-047: k6 with separate open (latency) and closed (capacity) models; gate on the median
- **Context:** A closed loop of 50 users with a p95 goal measured queueing, not overhead. On a shared laptop, p95 varied 27–367 ms between identical runs.
- **Decision:** `chat.js` = constant arrival rate (100 req/s) gated on median < 20 ms and no hangs; `capacity.js` = closed loop, gated on errors; plus correctness tests for rate limiting and chaos failover. Results in `docs/LOAD-TESTING.md`.
- **Consequences:** Stable, meaningful gates. Tail latency must be re-measured on deployment hardware.

## ADR-048: Render + MongoDB Atlas + Upstash for hosting
- **Options:** AWS/GCP; a VPS; Railway/Fly.
- **Decision:** Render web service from `render.yaml` (Docker, `/ready` health check, Singapore), Atlas M0, Upstash Redis over TLS with eviction off. Render generates `ADMIN_API_KEY` and `ENCRYPTION_KEY`.
- **Consequences:** ₹0, managed TLS, infra as one file. Free tier: cold starts, 0.1 CPU, Atlas open to `0.0.0.0/0` (no static egress IPs) protected by a generated password + TLS.
