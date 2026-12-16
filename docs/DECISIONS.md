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
