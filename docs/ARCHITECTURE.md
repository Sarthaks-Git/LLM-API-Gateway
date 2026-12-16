# Architecture

> Living document: updated at the end of every milestone. Last update: **M1**.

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
| Services | `src/services/` | Business rules: projects, API keys, authentication | M1 |
| Models | `src/models/` | Mongoose schemas + indexes: `Project`, `ApiKey` | M1 |
| Schemas | `src/schemas/` | Zod request schemas | M1 |
| Shared lib | `src/lib/` | Logger, `AppError` | M0 |
| | | `apiKeys` (generate/hash/safeEqual), `bearer` | M1 |

## 3. Request pipeline (order matters)

```mermaid
flowchart LR
  A[requestId] --> B[express.json 1 MB] --> C[health routes]
  C --> D["/admin: adminAuth → validate → handler"]
  D --> V["/v1: authKey → handler"]
  V --> N[notFound] --> E[errorHandler]
```

Layering: **routes** (HTTP only) → **services** (business rules, throw `AppError`) → **models** (schema + DB constraints).

## 4. Data stores

| Store | Holds | Why this store |
|---|---|---|
| MongoDB | projects, API keys (M1), usage logs (M3) | Durable, queryable, aggregations for the dashboard |
| Redis | (M5+) rate-limit counters, budget reservations, cache | In-memory, atomic, shared by all instances, TTLs |

### MongoDB collections

| Collection | Key fields | Indexes |
|---|---|---|
| `projects` | `name`, `description`, `status` (active/disabled), timestamps | `name` unique |
| `apikeys` | `projectId`, `name`, `prefix`, `hash`, `scopes`, `expiresAt`, `revokedAt`, `lastUsedAt` | `hash` unique · `{projectId, createdAt:-1}` |

## 5. Cross-cutting conventions

- **Error envelope:** `{ "error": { "code", "message", "requestId" } }` for every non-2xx response.
- **Request ID:** `X-Request-Id` on every response. An incoming ID is reused if it matches `^[A-Za-z0-9_-]{8,64}$`.
- **Logs:** one JSON object per line. Secrets, connection strings and API keys are never logged.
- **Health:** `/health` = liveness (no dependencies), `/ready` = readiness (Mongo + Redis).
- **Auth:** `/admin/*` uses `Authorization: Bearer <ADMIN_API_KEY>`. `/v1/*` uses `Authorization: Bearer gwk_…` → `req.auth = { keyId, projectId, scopes, ... }`.
- **Validation:** handlers only read `req.valid.{params,query,body}` (Zod-parsed, unknown fields stripped).
- **Output:** explicit serializers (`toPublicProject`, `toPublicKey`). Internal fields never leak.
- **Dependency injection:** `createApp({ ... })` receives its dependencies so tests can swap in fakes.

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
  GW -- provider keys, never echoed --> P
```

Everything arriving from clients is validated at the edge. Provider responses are treated as untrusted data too. See [SECURITY.md](SECURITY.md).
