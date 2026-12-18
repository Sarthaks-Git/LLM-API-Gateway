# Progress

| Milestone | Status | Date | Guide |
|---|---|---|---|
| M0 Project skeleton | ✅ Done | 2026-12-13 | [M0](milestones/M0-project-skeleton.md) |
| M1 Projects + API keys | ✅ Done | 2026-12-16 | [M1](milestones/M1-projects-and-api-keys.md) |
| M2 Provider adapters + `POST /v1/chat` | ✅ Done | 2026-12-18 | [M2](milestones/M2-providers-and-chat.md) |
| M3 Usage + cost logging | ✅ Done | 2026-12-18 | [M3](milestones/M3-usage-and-cost.md) |
| M4 SSE streaming | ✅ Done | 2026-12-18 | [M4](milestones/M4-sse-streaming.md) |
| M5 Redis rate limits | ✅ Done | 2026-12-18 | [M5](milestones/M5-rate-limiting.md) |
| M6 Budgets | ✅ Done | 2026-12-18 | [M6](milestones/M6-budgets.md) |
| M7 Groq, retries, circuit breaker, failover | ✅ Done | 2026-12-18 | [M7](milestones/M7-resilience.md) |
| M8 Dashboard | ✅ Done | 2026-12-18 | [M8](milestones/M8-dashboard.md) |
| M9 Production: Docker, CI, deploy, load tests | ✅ Done | 2026-12-18 | [M9](milestones/M9-production.md) |
| M10 Caching (optional) | ⏳ Planned | | |

## Log

### 2026-12-13: M0
- Express 5 skeleton, Zod config, Mongo + Redis fail-fast connections, `/health` + `/ready`, request IDs, error envelope, graceful shutdown, Docker Compose, 14 tests.

### 2026-12-16: M1
- Converted the M0 guide to Markdown. Added the architecture, decisions, workflows, security and progress docs.
- `ADMIN_API_KEY` config. Key helpers (generate, SHA-256 hash, constant-time compare).
- `Project` and `ApiKey` models with unique indexes.
- Zod `validate` middleware. Error envelope gains `details`.
- Admin auth. Project CRUD. Issue/list/revoke keys (plaintext shown once).
- `authKey` middleware, `requireScope`, `GET /v1/me`.
- 54 tests. Live smoke test passed (create → issue → use → revoke → 401).
- **Next (M2):** provider adapter interface, mock + Gemini, `POST /v1/chat`, provider keys encrypted with AES-256-GCM.

### 2026-12-18: M2
- AES-256-GCM helpers and `ENCRYPTION_KEY` config.
- Provider adapter contract, `ProviderError` kinds, model catalog (prices checked 2026-12-18), mock provider.
- Gemini adapter over REST `fetch` (mapping, thinking tokens, timeouts, error translation).
- Provider keys stored encrypted via `/admin/providers/:provider/key` (masked output, env fallback, 30 s cache).
- `POST /v1/chat` (OpenAI-style) and `GET /v1/models`; client-disconnect aborts the provider call.
- 104 tests. Live smoke test: mock chat 200, Gemini without key 503 `provider_not_configured`.
- **Next (M3):** usage logs with cost per request, written off the request path; usage summary endpoint.

### 2026-12-18: M3
- `UsageLog` model (compound + TTL indexes) and integer nano-USD cost function.
- Batched write-behind `usageRecorder` (bounded queue, retry, single-flight, flush on shutdown).
- `trackUsage` middleware logs every chat outcome (success, errors, disconnects); `X-Gateway-Cost-Usd` header.
- Usage reports via aggregation: `/admin/projects/:id/usage`, `/admin/projects/:id/usage/logs`, `/v1/usage`.
- 124 tests. Live smoke: 3 mock calls + 1 unknown model → summary shows 4 requests, 1 error.
- **Next (M4):** SSE streaming (`stream: true`), usage from the final chunk, mid-stream errors and disconnects.

### 2026-12-18: M4
- SSE parser (safe at any chunk boundary, UTF-8 aware) and backpressure-aware writer.
- `stream()` on mock and Gemini (`:streamGenerateContent?alt=sse`, idle timeout, thought filtering, upstream abort on early stop).
- `stream: true` on `/v1/chat`: OpenAI chunks + usage + `[DONE]`, JSON errors before the first byte, `event: error` after, heartbeat, disconnect handling, estimated usage when interrupted.
- 140 tests. Live smoke with `curl -N` shows chunks then `[DONE]`.
- **Next (M5):** Redis rate limits (requests/min and tokens/min per key) with Lua; 429 + `Retry-After`.

### 2026-12-18: M5
- Token bucket Lua script (Redis clock, debt, TTL) + `rateLimiter` service; atomicity proven with 100 concurrent requests.
- Per-project `limits` (RPM/TPM) with server defaults; safe partial updates.
- `rateLimit` middleware: 429 + `Retry-After` + `X-RateLimit-*`, post-response token charging, fail-open/closed.
- Failed-auth throttling per IP; `TRUST_PROXY`.
- 157 tests. Live smoke: limit 3/min → 200, 200, 200, 429 (Retry-After 20), 429.
- **Next (M6):** budgets in USD per project (reserve then settle; warn / downgrade / block with 402).

### 2026-12-18: M6
- Budget reserve Lua script + budget service (UTC months, `HSETNX` seeding from usage logs, MULTI settle).
- Project `budget` settings (block / downgrade / warn), validated downgrade model, partial updates.
- `enforceBudget` middleware: worst-case estimate, 402 `budget_exceeded`, downgrade, warn, `X-Budget-*` headers, settle on close, fail closed.
- `GET /v1/budget`, `GET /admin/projects/:id/budget`.
- 174 tests. Live smoke: budget set → `X-Budget-Remaining-Usd` header, `/v1/budget` report.

### 2026-12-18: M7
- OpenAI-compatible adapter; Groq registered (chat + streaming, 498, `x_groq.usage`).
- `withRetry` (exponential backoff + full jitter), circuit breaker (closed/open/half-open, fake-clock tests).
- Provider router + `withFailover` for chat and streams; catalog `fallbacks`; `X-Gateway-Fallback-From`; `provider_circuit_open`.
- Chaos switch (`CHAOS_ENABLED`, `/admin/chaos`), `/admin/providers/health`.
- 209 tests. Live smoke: chaos breaks `mock` → 6/6 requests answered by `mock-2`, breaker open after 5.

### 2026-12-18: M8
- `fallbackFrom` recorded in usage logs.
- `/admin/dashboard/overview` (`$facet`, `$percentile` p50/p95/p99, breakdowns, `$lookup` project names) and `/admin/dashboard/timeseries` (`$dateTrunc`, gap filling, bucket limits).
- React dashboard (Vite, hand-written SVG charts with tooltip + table view, light/dark), served at `/dashboard` with correct caching.
- 219 tests. Checked in a browser against live traffic with chaos enabled.
- **Next (M9):** security headers, CORS, Dockerfile, CI, deploy, k6 load tests.

### 2026-12-18: M9
- helmet (strict CSP) and opt-in CORS (`CORS_ORIGINS`).
- Multi-stage non-root Dockerfile; `docker compose --profile full up -d --build` runs the whole stack. Verified: non-root, read-only FS, graceful SIGTERM shutdown < 1 s.
- GitHub Actions CI: tests on Node 22 + 24 with real Mongo/Redis, dependency audit, Docker build. Green.
- k6: latency, capacity, rate-limit and chaos scripts. Profiling found two bottlenecks → auth cache + lean usage inserts: **118 → 334 req/s**, median overhead 4–6 ms, rate limit exact under a 300-request burst, 0 client errors with the primary provider failing 50%. See [LOAD-TESTING.md](LOAD-TESTING.md).
- `render.yaml` + [DEPLOY.md](DEPLOY.md) for Render + Atlas + Upstash (deploys only after CI passes).
- 229 tests.
- **Next (M10, optional):** response caching.
