# LLM API Gateway

[![CI](https://github.com/Sarthaks-Git/LLM-API-Gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Sarthaks-Git/LLM-API-Gateway/actions/workflows/ci.yml)

A single API that sits between your apps and LLM providers (Gemini, Groq). Apps call the gateway instead of the providers directly. The gateway handles:

- **API keys** per project (hashed, revocable)
- **Rate limits** on requests and tokens per minute (Redis, atomic)
- **Budgets** with warn, downgrade and block policies
- **Streaming** responses over SSE
- **Failover** between providers, with retries and a circuit breaker
- **Usage and cost tracking**, plus a dashboard

**Measured** (k6, one instance, laptop, mock provider; see [LOAD-TESTING.md](docs/LOAD-TESTING.md)):

| | |
|---|---|
| Throughput | **334 req/s**, 0 errors in 25,070 requests (was 118 before profiling-driven fixes) |
| Gateway overhead | **4–6 ms median** at 100 req/s |
| Rate limit under a 300-request concurrent burst (limit 100/min) | 103 allowed (100 + refill), 197 × 429 |
| Primary provider failing 50% of calls | **0** client-visible errors in 2,824 requests (retries + breaker + failover) |

229 automated tests run in CI against real MongoDB and Redis on Node 22 and 24.

## Architecture (current)

```
Client app ──HTTPS──▶ Gateway (Docker) ──▶ MongoDB  (projects, keys, usage logs)
                         │       │
                         │       └────────▶ Redis    (rate limits, budgets)
                         └──▶ Gemini / Groq (retries, circuit breakers, failover)
```

## Quick start

Requirements: Node.js 20+, and Docker (or local MongoDB + Redis).

```bash
cp .env.example .env
docker compose up -d       # starts MongoDB + Redis
npm install
npm run dev                # http://localhost:3000
npm run build:dashboard    # optional: builds the dashboard → http://localhost:3000/dashboard
```

```bash
curl localhost:3000/health   # liveness: {"status":"ok",...}
curl localhost:3000/ready    # readiness: checks MongoDB + Redis
npm run test:run             # run the test suite
```

Or run everything (gateway included) in Docker:

```bash
docker compose --profile full up -d --build   # http://localhost:3000, dashboard at /dashboard
```

Deploy to Render + MongoDB Atlas + Upstash (free tiers): [docs/DEPLOY.md](docs/DEPLOY.md).

## Project structure

```
src/
  app.js            builds the Express app (no network, testable)
  server.js         connects DBs, starts the server, graceful shutdown
  config/           env validation, MongoDB and Redis connections
  middleware/       request IDs, errors, validation, admin + API-key auth
  routes/           HTTP routes
  services/         business logic (projects, keys, chat, provider keys)
  models/           Mongoose models
  providers/        adapters (mock, Gemini, OpenAI-compatible/Groq), catalog, retries, breakers, chaos
  schemas/          Zod request schemas
  lib/              shared helpers (errors, logger, crypto, API keys)
tests/              Vitest + Supertest
load/               k6 load tests (latency, capacity, rate limit, chaos)
dashboard/          React (Vite) admin dashboard, served at /dashboard once built
docs/               architecture, decisions, workflows, progress, milestone guides
```

## API so far

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready` | none | Liveness / readiness |
| POST, GET | `/admin/projects` | admin token | Create / list projects |
| GET, PATCH | `/admin/projects/:id` | admin token | Get / update (name, description, status, `limits`, `budget`) |
| POST, GET | `/admin/projects/:id/keys` | admin token | Issue (key shown once) / list keys |
| POST | `/admin/keys/:id/revoke` | admin token | Revoke a key (idempotent) |
| GET | `/v1/me` | project API key | Check which project and key you are |
| GET | `/v1/models` | project API key | Models you can call |
| POST | `/v1/chat` | project API key (`chat` scope) | OpenAI-style chat completion (mock, Gemini); `"stream": true` for SSE |
| GET | `/v1/usage` | project API key | Your project's usage and cost (`?from&to`) |
| GET | `/admin/projects/:id/usage` | admin token | Usage summary per model (`?from&to`) |
| GET | `/admin/projects/:id/usage/logs` | admin token | Recent request logs (`?limit&status`) |
| GET | `/v1/budget` | project API key | Your project's budget, spend and remaining (this month) |
| GET | `/admin/projects/:id/budget` | admin token | Budget status for a project |
| GET | `/admin/providers` | admin token | Which provider keys are configured (masked) |
| GET | `/admin/providers/health` | admin token | Circuit-breaker state per provider |
| GET | `/admin/dashboard/overview` | admin token | Totals, p50/p95/p99 latency, error rate, breakdowns (`?from&to&projectId`) |
| GET | `/admin/dashboard/timeseries` | admin token | Metrics per minute/hour/day bucket (`?bucket&from&to&projectId`) |
| GET / PUT / DELETE | `/admin/chaos[/:provider]` | admin token | Inject failures/latency (only when `CHAOS_ENABLED=true`) |
| PUT, DELETE | `/admin/providers/:provider/key` | admin token | Store (encrypted) / remove a provider key |

Errors always look like `{"error":{"code","message","requestId"}}`.

## Documentation

- [Architecture](docs/ARCHITECTURE.md): components, data model, pipeline
- [Decisions](docs/DECISIONS.md): ADRs, why each choice was made
- [Security](docs/SECURITY.md): threats and mitigations
- [Workflows](docs/WORKFLOWS.md): setup, dev loop, tests, Docker, CI, runbook
- [Load testing](docs/LOAD-TESTING.md): method, results, what profiling found
- [Deploy](docs/DEPLOY.md): Render + Atlas + Upstash, step by step
- [Progress](docs/PROGRESS.md): milestone log
- [Build guide](docs/build-guide/README.md): rebuild the whole project from an empty folder, file by file, with every line explained and the alternatives
- Milestone guides: [M0 Skeleton](docs/milestones/M0-project-skeleton.md) · [M1 Projects + API keys](docs/milestones/M1-projects-and-api-keys.md) · [M2 Providers + chat](docs/milestones/M2-providers-and-chat.md) · [M3 Usage + cost](docs/milestones/M3-usage-and-cost.md) · [M4 SSE streaming](docs/milestones/M4-sse-streaming.md) · [M5 Rate limiting](docs/milestones/M5-rate-limiting.md) · [M6 Budgets](docs/milestones/M6-budgets.md) · [M7 Resilience](docs/milestones/M7-resilience.md) · [M8 Dashboard](docs/milestones/M8-dashboard.md) · [M9 Production](docs/milestones/M9-production.md)

## Roadmap

- [x] M0: Project skeleton, config validation, health/readiness, error format
- [x] M1: Projects and API keys
- [x] M2: Provider adapters (mock, Gemini) and `POST /v1/chat`
- [x] M3: Usage and cost logging
- [x] M4: SSE streaming
- [x] M5: Redis rate limiting
- [x] M6: Budgets
- [x] M7: Groq, retries, circuit breaker, failover
- [x] M8: Dashboard
- [x] M9: Security headers, Docker, CI, load tests, deploy blueprint
- [ ] M10: Caching (exact and semantic)
