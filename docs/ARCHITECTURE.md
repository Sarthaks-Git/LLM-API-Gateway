# Architecture

> Living document: updated at the end of every milestone. Last update: **M8**.

## 1. What the system is

A single HTTP API in front of several LLM providers. Client apps authenticate with a per-project API key. The gateway enforces limits and budgets, routes each request to a healthy provider, streams the answer back, and records usage and cost.

```mermaid
flowchart LR
  C[Client apps] -->|HTTPS + API key| GW[Gateway<br/>Node.js + Express 5]
  Admin[Admin / dashboard] -->|admin token| GW
  GW --> P1[Gemini]
  GW --> P2[Groq]
  GW --> P3[Mock provider]
  GW <--> M[(MongoDB<br/>projects · keys · usage)]
  GW <--> R[(Redis<br/>rate limits · budgets · cache)]
```

## 2. Components

| Component | Folder | Responsibility | Since |
|---|---|---|---|
| Entry point | `src/server.js` | Connect DBs, listen, graceful shutdown | M0 |
| App factory | `src/app.js` | Build the middleware pipeline (no I/O, testable) | M0 |
| Config | `src/config/` | Validate env (Zod), MongoDB and Redis connections | M0 |
| Middleware | `src/middleware/` | Request IDs, errors | M0 |
| | | `validate` (Zod), `adminAuth`, `authKey` + `requireScope` | M1 |
| Routes | `src/routes/` | `/health`, `/ready` | M0 |
| | | `/admin/*` (projects, keys), `/v1/me` | M1 |
| | | `/v1/chat`, `/v1/models`, `/admin/providers` | M2 |
| | | `/v1/usage`, `/admin/projects/:id/usage`, `/admin/projects/:id/usage/logs` | M3 |
| | | `chatStream.js`: `stream: true` → SSE | M4 |
| | | `/v1/budget`, `/admin/projects/:id/budget` | M6 |
| | | `/admin/providers/health`, `/admin/chaos` (only with `CHAOS_ENABLED`) | M7 |
| | | `/admin/dashboard/overview`, `/admin/dashboard/timeseries`; static `/dashboard` | M8 |
| Services | `src/services/` | Business rules: projects, API keys, authentication | M1 |
| | | `chat.service` (route model → adapter → OpenAI format), `providerKeys.service` | M2 |
| | | `usageRecorder` (batched write-behind), `usage.service` (aggregation reports) | M3 |
| | | `rateLimiter` (Redis token buckets via Lua) | M5 |
| | | `budget.service` (reserve/settle, seeding, reports) | M6 |
| | | `dashboard.service` (`$facet`, `$percentile`, `$dateTrunc`, gap filling) | M8 |
| | | `authCache` (10 s in-memory cache of successful key lookups) | M9 |
| Dashboard | `dashboard/` | Vite + React admin UI (SVG charts), built to `dashboard/dist` | M8 |
| Packaging + CI | `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, `render.yaml` | Image, local full stack, CI gate, deployment blueprint | M9 |
| Load tests | `load/` | k6 latency, capacity, rate-limit and chaos scripts | M9 |
| Models | `src/models/` | Mongoose schemas + indexes: `Project`, `ApiKey` | M1 |
| | | `ProviderCredential` (encrypted provider keys) | M2 |
| | | `UsageLog` (one row per chat attempt, TTL retention) | M3 |
| Providers | `src/providers/` | Adapter contract, `ProviderError` kinds, model catalog, mock + Gemini adapters, registry | M2 |
| | | `openaiCompatible` (Groq), `resilience` (retry + breaker), `router` (candidates + breakers), `chaos` | M7 |
| | | `stream()` async generators (Gemini `?alt=sse`, idle timeout) | M4 |
| Schemas | `src/schemas/` | Zod request schemas | M1 |
| Shared lib | `src/lib/` | Logger, `AppError` | M0 |
| | | `apiKeys` (generate/hash/safeEqual), `bearer` | M1 |
| | | `crypto` (AES-256-GCM encrypt/decrypt/mask) | M2 |
| | | `cost` (integer nano-USD) · middleware `trackUsage` | M3 |
| | | `sse` (parser + backpressure-aware writer) | M4 |
| | | `lua/tokenBucket.lua` · middleware `rateLimit`, `createAuthKey` (failed-auth throttling) | M5 |
| | | `lua/budgetReserve.lua` · middleware `enforceBudget` | M6 |

## 3. Request pipeline (order matters)

```mermaid
flowchart LR
  A[requestId] --> H[helmet + CORS if configured] --> B[express.json 1 MB] --> C[health routes]
  C --> D["/admin: adminAuth → validate → handler"]
  D --> V["/v1: authKey → handler"]
  V --> CH["/v1/chat: trackUsage → requireScope chat → rateLimit → validate → enforceBudget → chat.service → adapter"]
  CH --> N[notFound] --> E[errorHandler]
```

Layering: **routes** (HTTP only) → **services** (business rules, throw `AppError`) → **models** (schema + DB constraints).

## 4. Data stores

| Store | Holds | Why this store |
|---|---|---|
| MongoDB | projects, API keys (M1), provider credentials (M2), usage logs (M3) | Durable, queryable, aggregations for the dashboard |
| Redis | rate-limit buckets (M5): `rl:req:<project>`, `rl:tok:<project>`, `rl:authfail:<ip>`; budgets (M6): `budget:<project>:<YYYY-MM>` {spent, reserved, seeded}; cache (M10) | In-memory, atomic (Lua), shared by all instances, TTLs |

### MongoDB collections

| Collection | Key fields | Indexes |
|---|---|---|
| `projects` | `name`, `description`, `status` (active/disabled), `limits.{requestsPerMinute,tokensPerMinute}` (null = defaults), `budget.{monthlyUsd,policy,warnAtPercent,downgradeModel}`, timestamps | `name` unique |
| `apikeys` | `projectId`, `name`, `prefix`, `hash`, `scopes`, `expiresAt`, `revokedAt`, `lastUsedAt` | `hash` unique · `{projectId, createdAt:-1}` |
| `providercredentials` | `provider` (gemini/groq), `ciphertext` (`v1:iv:tag:ct`), `last4` | `provider` unique |
| `usagelogs` | `projectId`, `keyId`, `requestId`, `model`, `provider`, `status`, `httpStatus`, `errorCode`, tokens, `costNanoUsd`, `latencyMs`, `stream`, `createdAt` | `{projectId, createdAt:-1}` · TTL on `createdAt` (`USAGE_RETENTION_DAYS`) |

## 5. Cross-cutting conventions

- **Error envelope:** `{ "error": { "code", "message", "requestId" } }` for every non-2xx response.
- **Request ID:** `X-Request-Id` on every response. An incoming ID is reused if it matches `^[A-Za-z0-9_-]{8,64}$`.
- **Logs:** one JSON object per line. Secrets, connection strings and API keys are never logged.
- **Health:** `/health` = liveness (no dependencies), `/ready` = readiness (Mongo + Redis).
- **Auth:** `/admin/*` uses `Authorization: Bearer <ADMIN_API_KEY>`. `/v1/*` uses `Authorization: Bearer gwk_…` → `req.auth = { keyId, projectId, scopes, ... }`.
- **Validation:** handlers only read `req.valid.{params,query,body}` (Zod-parsed, unknown fields stripped).
- **Output:** explicit serializers (`toPublicProject`, `toPublicKey`). Internal fields never leak.
- **Dependency injection:** `createApp({ checks, adminKey, providers })` receives its dependencies so tests can swap in fakes (e.g. a Gemini adapter with a fake `fetch`).
- **Providers:** every adapter implements `chat(request, {apiKey, signal}) → {content, finishReason, usage}` and throws only `ProviderError` with a `kind` (`auth`, `rate_limited`, `timeout`, `unavailable`, `bad_request`, `not_configured`, `circuit_open`). Kinds map to 502/503/504/400 for clients; upstream text is logged, never forwarded.
- **Money:** integer nano-USD (`costNanoUsd`) everywhere; converted to `costUsd` only in responses.
- **Usage logging:** `trackUsage` records every authenticated chat outcome on `res 'close'`; rows are batched (1 s / 100 rows) and flushed on shutdown.
- **Streaming:** adapters expose `stream()` yielding `delta`… then one `done {finishReason, usage}`. The gateway waits for the first event before sending SSE headers (so early failures keep real status codes); later failures become `event: error` without `[DONE]`. Heartbeat `: ping` every 15 s; `X-Accel-Buffering: no`.
- **Rate limits:** per project, token bucket in Redis (Lua, Redis clock, TTL). RPM pre-paid; TPM post-paid (charged on `res 'close'`, may go into debt). 429 + `Retry-After` + `X-RateLimit-*`. Redis down → fail open (default) or 503.
- **Resilience:** `withFailover` tries the requested model, then its catalog `fallbacks`; per candidate: skip if no key or breaker open, else retry transient errors (backoff + full jitter). One in-memory circuit breaker per provider. Streams fail over only before the first event.
- **Budgets:** reserve worst-case cost (Lua) → run → settle actual (MULTI) on `res 'close'`. Policies block (402) / downgrade / warn. Redis counter rebuilt from usage logs when missing. Fail closed by default (budgeted projects only).
- **Auth cache:** successful key lookups cached in memory for `AUTH_CACHE_TTL_MS` (10 s); admin changes clear it. Usage rows are inserted lean (pre-typed) so flushes don't block the event loop.
- **Client IP:** `trust proxy = TRUST_PROXY` hops; used for failed-auth throttling.
- **Chat format:** OpenAI Chat Completions request/response shape, plus a `provider` field and `X-Gateway-Provider` / `X-Gateway-Latency-Ms` headers.

## 6. Trust boundaries

```mermaid
flowchart LR
  subgraph Internet[Untrusted]
    C[Client apps]
  end
  subgraph Gateway[Trusted process]
    GW[Gateway]
  end
  subgraph Providers[Third parties]
    P[LLM providers]
  end
  C -- validate everything --> GW
  GW -- provider keys (AES-256-GCM at rest), never echoed, timeout on every call --> P
```

Everything arriving from clients is validated at the edge. Provider responses are treated as untrusted data too. See [SECURITY.md](SECURITY.md).

## 7. Deployment

```mermaid
flowchart LR
  Dev[push to main] --> CI[GitHub Actions<br/>tests · audit · docker build]
  CI -->|checks pass| R[Render web service<br/>Docker image, /ready health check]
  R -->|TLS| A[(MongoDB Atlas)]
  R -->|TLS rediss://| U[(Upstash Redis)]
```

One stateless container; all state lives in MongoDB and Redis, so more instances can be added. The only per-instance state is the circuit breakers and the 10 s auth cache. Steps: [DEPLOY.md](DEPLOY.md). Performance numbers: [LOAD-TESTING.md](LOAD-TESTING.md).
