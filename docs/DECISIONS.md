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
